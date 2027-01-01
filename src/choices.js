import { randomBytes } from "node:crypto";
import { compareVersions } from "./ledger.js";
import { isUnused } from "./schema.js";

// The main database's side of the ledger. It gives every change a version,
// saves it in both places in the right order, and settles what was interrupted.
//
// Turning something off, deleting it or changing it goes to the ledger first.
// Turning something on goes to the ledger last. So if only half of it happens,
// the ledger and this database disagree, and nothing is sent.
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ANSWER_WITHIN = 5000;
const UNFINISHED_AFTER = 10 * MINUTE; // Before then it may still be going on.
const FORGET_DELETED = 62 * DAY; // By then the ledger has forgotten it too.
const AT_ONCE = 200;

const tryLater = (message) => Object.assign(new Error(message), { status: 503, code: "TryLater" });
const versionOf = (row) => [row.restore, row.count];

// `opened` runs once the ledger has let us in, before anything else can happen.
export function createChoices({ db, now, ledger, opened = async () => {}, log = () => {} }) {
  // Waits a few seconds for the ledger. Throws if it doesn't answer, which
  // doesn't mean it did nothing.
  async function within(question) {
    let timer;
    try {
      return await Promise.race([
        question(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("No answer")), ANSWER_WITHIN); }),
      ]);
    } catch {
      throw tryLater("That didn't work just now. Try again in a minute.");
    } finally {
      clearTimeout(timer);
    }
  }
  async function ask(name, ...input) {
    const { answer, refused } = await within(async () => {
      const { answer, closed: refused } = await ledger.ask(office().id, name, input);
      return { answer: await answer, refused };
    });
    if (!refused) return answer;
    checked = undefined;
    throw closed();
  }
  const office = () => db.get("SELECT * FROM office");

  // Checks once that this is the ledger's own office, and that it isn't from
  // before a restore. If not, it answers nobody and sends nothing. Only we can
  // change that: nothing here does.
  let checked;
  let reopenedAt = null;
  const ready = () => (checked ??= check().catch((error) => {
    checked = undefined;
    throw error;
  }));
  async function check() {
    // Saved before the ledger hears it, so it's the same one after a crash.
    db.run("UPDATE office SET id = ? WHERE id IS NULL", randomBytes(16).toString("hex"));
    // Once accepted, never again: a ledger that doesn't know us has been lost,
    // along with what people turned off.
    const isNew = !office().accepted;
    const empty = isUnused(db);
    if (isNew && (await within(() => ledger.meet(office().id, { empty }))) !== true) {
      nameIt(empty);
      throw closed();
    }
    const { restore, restoring, reopened } = await ask("state");
    if (restoring) throw closed();
    // A new database starts with a new ledger, or takes over a lost one's. Both
    // are saved together, so it can't be let in with the wrong number.
    db.run("UPDATE office SET accepted = 1, restore = iif(restore = 0 AND ?, ?, restore)", restore === 1 || (isNew && empty) ? 1 : 0, restore);
    if (restore !== office().restore) throw closed();
    reopenedAt = reopened;
    await opened();
  }
  // Says which office this is, so that we can name it if the other one is lost.
  // At most once a day: a closed site asks the ledger again for every visitor.
  const nameIt = (empty) => {
    if (!empty || db.get("SELECT 1 FROM times WHERE name = 'named' AND at > ?", now() - DAY)) return;
    db.run("INSERT INTO times (name, at) VALUES ('named', ?) ON CONFLICT (name) DO UPDATE SET at = excluded.at", now());
    log(`This ledger belongs to another office. This one is new and empty: ${office().id}`);
  };
  const closed = () => Object.assign(tryLater("Talk Soon is closed while we fix something. Your letters are safe in your account."), { closed: true });

  const next = () => versionOf(db.get("UPDATE office SET count = count + 1 RETURNING restore, count"));
  const get = (did, item, kind) => db.get("SELECT * FROM choices WHERE did = ? AND item = ? AND kind = ?", did, item ?? "", kind);
  const about = ({ did, item, kind }) => ({ did, kind, ...(item && { item }) });
  const later = (name, input) => db.run("INSERT INTO to_confirm (name, input) VALUES (?, ?)", name, JSON.stringify(input));

  // Changes still waiting for the ledger. A newer deletion ends them.
  const going = new Set();
  // Saves a change here, unless a newer one already is. `apply` makes the change
  // itself, in the same step.
  const save = ({ did, item, kind, value, version, apply, change }, noted) =>
    db.together(() => {
      const old = get(did, item, kind);
      if (change?.over || (old && compareVersions(versionOf(old), version) > 0)) return false;
      apply(version);
      if (value === "deleted")
        for (const other of going)
          if (other.did === did && (kind === "account" || other.item === item) && compareVersions(other.version, version) < 0) other.over = true;
      if (kind !== "account")
        db.run(`INSERT INTO choices (did, item, kind, restore, count, value, noted, saved) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (did, item, kind) DO UPDATE SET restore = excluded.restore, count = excluded.count,
            value = excluded.value, noted = excluded.noted, saved = excluded.saved`,
          did, item ?? "", kind, ...version, typeof value === "string" ? value : "", noted ? 1 : 0, now());
      if (noted) later("confirm", { ...about({ did, item, kind }), version, restore: office().restore });
      return true;
    });

  // The ledger has this exact version, and now we know it.
  const note = ({ did, item, kind, version }) =>
    db.together(() => {
      const noted = db.get(`UPDATE choices SET noted = 1 WHERE did = ? AND item = ? AND kind = ?
        AND restore = ? AND count = ? RETURNING 1`, did, item ?? "", kind, ...version);
      if (noted) later("confirm", { ...about({ did, item, kind }), version, restore: version[0] });
    });

  // Makes one change in both places. False if something newer won.
  async function change(input) {
    const { did, item, kind, value, version } = input;
    const mine = { did, item, kind, version, over: false };
    going.add(mine);
    try {
      const officeFirst = value === "on";
      if (officeFirst && !save({ ...input, change: mine }, false)) return false;
      const answer = await ask("record", { ...about(input), value, version });
      if (answer.restore) {
        checked = undefined;
        throw closed();
      }
      if (!answer.saved) return false;
      if (!officeFirst) return save({ ...input, change: mine }, true);
      note(input);
      return true;
    } finally {
      going.delete(mine);
      await confirm();
    }
  }

  // Tells the ledger what's safely saved here. Anything that doesn't get through
  // stays on the list, for after the next change or the daily job.
  async function confirm() {
    for (const { id, name, input } of db.all("SELECT * FROM to_confirm ORDER BY id LIMIT ?", AT_ONCE)) {
      try {
        await ask(name, JSON.parse(input));
      } catch {
        return;
      }
      db.run("DELETE FROM to_confirm WHERE id = ?", id);
    }
  }

  return {
    ask,
    ready,
    get,
    change,
    // The versions of changes to one letter that are still on their way. Deleting
    // the account changes them all.
    onTheirWay: (did, item) => [...going].filter((other) => other.did === did && (other.item === item || other.kind === "account")).map(({ version }) => version),
    // Notes that a letter changed in a way the ledger doesn't have, or may not. It
    // isn't anyone's choice: it only makes an older request read the letter again.
    // The ledger never hears of it, and it's forgotten like a deletion. With no
    // `item`, it's about everything the person had.
    mark: (did, item, version) =>
      db.run(`INSERT INTO choices (did, item, kind, restore, count, value, noted, saved) VALUES (?, ?, 'reread', ?, ?, 'deleted', 1, ?)
        ON CONFLICT (did, item, kind) DO UPDATE SET restore = excluded.restore, count = excluded.count, saved = excluded.saved
        WHERE (excluded.restore, excluded.count) > (choices.restore, choices.count)`, did, item, ...version, now()),
    later,
    confirm,
    // Whether a restore is unfinished. Throws if the ledger doesn't answer, or
    // isn't ours.
    async isRestoring() {
      await ready();
      const { restore, restoring } = await ask("state");
      return restoring || restore !== office().restore;
    },
    // When this office took over from a lost one, or null.
    reopened: () => reopenedAt,
    // For an office that took over from a lost one: what the ledger still has
    // about these, in the same order. Any other office has it all already.
    lookBack: async (list) => (office().restore > 1 ? ask("lookAll", list.map(about)) : list.map(() => null)),
    // Saves one of those here, as it was. Not if it's been changed since.
    takeBack: (thing, { value, version }, apply) => save({ ...thing, value, version, apply }, true),
    // For a new change. Taken before waiting for anything else, so the order
    // people asked in is the order that counts.
    async version() {
      await ready();
      return next();
    },
    // For something that takes two changes. Both are taken now, so neither can
    // beat something the person asks for while the first is being saved.
    async versions() {
      await ready();
      return [next(), next()];
    },
    // Whether this is still the newest change to this choice.
    isNewest(did, item, kind, version) {
      const row = get(did, item, kind);
      return !!row && compareVersions(versionOf(row), version) === 0;
    },
    // What to tell the ledger about a choice. null means it's never been
    // changed: nothing is saved here, and it's one that starts on. Anything else
    // that isn't here is missing, and the ledger refuses it.
    told(did, item, kind) {
      const row = get(did, item, kind);
      if (row) return { version: versionOf(row), noted: !!row.noted };
      return ["delivery", "reminder", "date"].includes(kind) ? null : undefined;
    },

    // The daily job. Settles every change that was interrupted:
    //   on or off      it's off, unless both already agree
    //   date           the ledger has the new one, so it's copied here
    //   email address  the old one is removed, and the person is asked again
    //   deletion       it's finished
    // `things` lists everything here the ledger could know about. `missing`
    // lists what's on without a version, which only an older database has.
    // `settle` makes one of those changes.
    async repair({ things, missing, settle }) {
      await ready();
      await confirm();
      for (const row of db.all("SELECT * FROM choices WHERE noted = 0 AND saved <= ?", now() - UNFINISHED_AFTER)) {
        const item = row.item || undefined;
        // Maybe only the answer was lost.
        const entry = await ask("look", about({ ...row, item }));
        // The person may have changed it while we were asking.
        const still = get(row.did, item, row.kind);
        if (!still || still.noted || compareVersions(versionOf(still), versionOf(row)) !== 0) continue;
        if (entry && compareVersions(entry.version, versionOf(row)) === 0) note({ ...row, item, version: versionOf(row) });
        else await change({ ...about({ ...row, item }), value: "off", version: next(), apply: settle({ did: row.did, item, kind: row.kind, value: "off" }) });
      }
      for (const thing of missing()) if (!get(thing.did, thing.item, thing.kind)) await change({ ...thing, version: next(), apply: settle(thing) });
      // Once everything is confirmed, they agree.
      if ((await ask("report")).unconfirmed) {
        const list = things();
        for (let i = 0; i < list.length; i += AT_ONCE) {
          const some = list.slice(i, i + AT_ONCE);
          const entries = await ask("lookAll", some.map(about));
          some.forEach(({ did, item, kind }, n) => {
            const entry = entries[n];
            const here = get(did, item, kind);
            if (!entry || entry.version[0] !== db.get("SELECT restore FROM office").restore || (here && compareVersions(versionOf(here), entry.version) >= 0)) return;
            const { value, version } = entry;
            save({ did, item, kind, value, version, apply: settle({ did, item, kind, value }) }, true);
          });
        }
        await confirm();
      }
      db.run("DELETE FROM choices WHERE value = 'deleted' AND noted = 1 AND saved <= ?", now() - FORGET_DELETED);
      await ask("tidy");
    },
  };
}
