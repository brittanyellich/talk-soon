import { compareVersions } from "./ledger.js";
import { keyTime } from "./shared/letters.js";

// After the office was restored from an older copy, this puts back what people
// changed since. The ledger only has keyed hashes, so we can't read a list from it.
// We ask about everyone and every letter we have instead.
//
// It's also for later, when someone comes back that the copy doesn't know, or has a
// letter it doesn't know. What they'd turned off has to stay off.
const AT_ONCE = 200;
const CHANNELS = ["dm", "email", "pretend"]; // "pretend" is only for test letters.
const KNOWN = ["sent", "unsure"];
const stop = (why) => Object.assign(new Error(`The restore stopped: ${why}`), { stopped: true });
const isOff = (value) => ["off", "removed", "deleted"].includes(value);

// `inside` has what reminders.js uses itself to change something here.
export function createPutBack({ q, together, now, choices, inside }) {
  const { makes, save, deleteOlder, notedDeletions, leavingAs, addressOf, wanted, wentOut, endOldDay, fits, countDeletion, deletionsOf, markDeleted, done } = inside;
  const restoreNumber = () => q("SELECT restore FROM office").get().restore;
  const deletedBy = (did, version) => notedDeletions(did).some((row) => row && compareVersions([row.restore, row.count], version) >= 0);
  const isDeletedSince = (did, version) => notedDeletions(did).some((row) => row && compareVersions([row.restore, row.count], version) > 0);

  const isNew = (did, item) => !q("SELECT 1 FROM reminders WHERE did = ? AND letter = ?").get(did, item) &&
    !["reminder", "date", "reread"].some((kind) => choices.get(did, item, kind));

  // A reminder that was turned on again. Its new date comes with it, if the ledger
  // has one. If not, there's no reminder here until the app adds it again with the
  // date it reads from the letter.
  const turnOn = (did, item, date) => (version) => {
    if (!isOff(choices.get(did, item, "reminder")?.value)) return;
    if (wentOut(did, item) || !endOldDay(did, item)) return;
    q("DELETE FROM reminders WHERE did = ? AND letter = ? AND done = 1 AND test = 0").run(did, item);
    if (date && wanted(did) && fits(did, item, date)) save(did, item, date, version);
  };

  // Saves how a reminder went, as the ledger has it. `wasOn` says which ways of
  // sending were on in the copy.
  const putResult = (did, item, channel, result, wasOn) => {
    const reminder = q("SELECT * FROM reminders WHERE did = ? AND letter = ?").get(did, item);
    const old = q("SELECT * FROM deliveries WHERE did = ? AND letter = ? AND channel = ?").get(did, item, channel);
    if (result && KNOWN.includes(result.status)) {
      if (!reminder) return; // It was deleted, or we never knew it.
      q(`INSERT INTO deliveries (did, letter, channel, status, next_try, reason, test, attempt) VALUES (?, ?, ?, ?, 0, ?, ?, ?)
         ON CONFLICT (did, letter, channel) DO UPDATE SET status = excluded.status, next_try = 0, reason = excluded.reason,
           attempt = excluded.attempt, outcome = NULL, retry_at = NULL, due = NULL`)
        .run(did, item, channel, result.status, result.status === "unsure" ? "NoAnswer" : null, reminder.test, result.attempt);
      if (reminder.done) return;
      // It went out, so this letter is done. Any other way that was on is still due.
      for (const other of wasOn)
        if (other !== channel) q("INSERT OR IGNORE INTO deliveries (did, letter, channel, status, next_try, test, due) VALUES (?, ?, ?, 'pending', 0, ?, ?)")
          .run(did, item, other, reminder.test, now());
      q(`UPDATE reminders SET ${done} WHERE did = ? AND letter = ?`).run(did, item);
      return;
    }
    // It was on its way when the copy was made. Nothing went out, or the ledger
    // would know, so it's still due, unless it was turned off.
    if (!old || !["sending", "stopping", "reporting"].includes(old.status)) return;
    const went = old.status === "reporting" ? old.outcome : old.status === "stopping" ? "off" : "pending";
    const status = went === "pending" && !addressOf({ did, channel }) ? "off" : went;
    q(`UPDATE deliveries SET status = ?, next_try = ?, outcome = NULL, retry_at = NULL, attempt = NULL,
         due = CASE ? WHEN 'pending' THEN coalesce(due, ?) END
       WHERE did = ? AND letter = ? AND channel = ?`).run(status, status === "pending" ? now() : 0, status, now(), did, item, channel);
  };

  const inBatches = async (name, list) => {
    const answers = [];
    for (let i = 0; i < list.length; i += AT_ONCE) {
      const some = list.slice(i, i + AT_ONCE);
      const answer = await choices.ask(name, some);
      if (!Array.isArray(answer) || answer.length !== some.length) throw stop("the ledger gave half an answer");
      answers.push(...answer);
    }
    return answers;
  };
  // Everything the ledger has about one person, and about every letter we have.
  const ask = async (did) => {
    const items = q(`SELECT letter AS item FROM reminders WHERE did = ? UNION SELECT letter FROM deliveries WHERE did = ?
      UNION SELECT item FROM choices WHERE did = ? AND kind IN ('reminder', 'date', 'reread') AND item <> '' ORDER BY item`).all(did, did, did).map(({ item }) => item);
    const things = [...["account", "delivery", "dm", "address"].map((kind) => ({ did, kind })),
      ...items.flatMap((item) => ["reminder", "date"].map((kind) => ({ did, item, kind })))];
    const sends = items.flatMap((item) => CHANNELS.map((channel) => ({ did, item, channel })));
    const entries = await inBatches("lookAll", things);
    const results = await inBatches("lookSends", sends);
    return {
      items,
      entries: things.map((thing, n) => ({ ...thing, ...entries[n], has: !!entries[n] })),
      results: sends.map((send, n) => ({ ...send, result: results[n] })),
    };
  };
  const nextVersion = (restore) => [restore, q("UPDATE office SET count = count + 1 RETURNING count").get().count];

  const people = `SELECT did FROM people UNION SELECT did FROM reminders UNION SELECT did FROM choices WHERE kind <> 'reread'
    UNION SELECT did FROM leaving`;
  return {
    // The first person after this one, or undefined.
    personAfter: (did) =>
      q(`SELECT min(did) AS did FROM (SELECT did FROM (${people}) UNION SELECT did FROM deliveries) WHERE did > ?`).get(did ?? "").did ?? undefined,

    // Puts back everything about one person, in one step. Safe to repeat. `reached`
    // runs in the same step, to save how far we are.
    async put(did, restore, reached = () => {}) {
      const { items, entries, results } = await ask(did);
      const find = (item, kind) => entries.find((entry) => entry.has && entry.item === item && entry.kind === kind);
      together(() => {
        const wasOn = CHANNELS.filter((channel) => channel !== "pretend" && addressOf({ did, channel }));
        const deleted = find(undefined, "account");
        const leaving = leavingAs(did);
        // The ledger had every one of these before the office was replaced.
        if (leaving && !(deleted && compareVersions(deleted.version, [leaving.restore, leaving.count]) >= 0))
          throw stop("someone asked to be deleted, and the ledger doesn't know");
        if (deleted) {
          choices.takeOver({ ...deleted, apply: (version) => {
            countDeletion(did);
            deleteOlder(did, version);
          } }, restore);
          q("DELETE FROM leaving WHERE did = ?").run(did);
        }
        const take = (entry, apply) => {
          const before = choices.get(did, entry.item, entry.kind);
          // Something that hadn't reached the ledger can be newer. The daily job
          // turns it off. Anything else can't be.
          if (choices.takeOver({ ...entry, apply }, restore) === "ours" && before.noted) throw stop("the ledger is missing something newer");
        };
        // What's on first, so nobody has everything off in between: that would
        // remove their letters.
        const own = entries.filter((entry) => entry.has && entry.item === undefined && entry.kind !== "account");
        for (const entry of own.sort((a, b) => isOff(a.value) - isOff(b.value))) take(entry, makes[entry.kind](entry));
        for (const item of items) {
          const reminder = find(item, "reminder");
          const date = find(item, "date");
          if (reminder) take(reminder, reminder.value === "on" ? turnOn(did, item, date?.value) : makes.reminder(reminder));
          if (date) take(date, makes.date(date));
          for (const { channel, result } of results.filter((one) => one.item === item))
            putResult(did, item, channel, result, wasOn);
          // A page from before this has to read the letter again.
          choices.mark(did, item, nextVersion(restore));
        }
        q("UPDATE reminders SET moving = NULL WHERE did = ?").run(did);
        reached();
      });
    },

    // Whether everything about one person agrees with the ledger now.
    async check(did) {
      const { entries, results } = await ask(did);
      const wrong = (what) => { throw stop(`${what} wasn't put back`); };
      if (leavingAs(did)) wrong("a deletion");
      for (const { has, item, kind, version } of entries) {
        if (!has) continue;
        if (kind === "account") {
          if (!deletedBy(did, version)) wrong("a deletion");
          continue;
        }
        const row = choices.get(did, item, kind);
        const order = row ? compareVersions([row.restore, row.count], version) : -1;
        if (order < 0 || (order > 0 && row.noted)) wrong("a choice");
      }
      for (const { item, channel, result } of results) {
        const row = q("SELECT status FROM deliveries WHERE did = ? AND letter = ? AND channel = ?").get(did, item, channel);
        const reminder = q("SELECT 1 FROM reminders WHERE did = ? AND letter = ?").get(did, item);
        if (reminder && KNOWN.includes(result?.status) && row?.status !== result.status) wrong("a result");
        if (["sending", "stopping", "reporting"].includes(row?.status)) wrong("a result");
      }
    },

    // Before anything new is saved about someone, or about a letter, that we don't
    // have. Only after a restore: until then, what we don't have is new. If the
    // ledger doesn't answer, this throws and nothing is added.
    wasRestored: () => restoreNumber() > 1,

    // They can delete their account while we wait. Then the answer is from before
    // that, so nothing in it is used, even if they've come back since. True if the
    // ledger was asked about this letter.
    async comeBack(did, item) {
      const before = deletionsOf(did);
      const isOld = () => !!leavingAs(did) || deletionsOf(did) !== before;
      await choices.ready();
      if (isOld()) return false;
      if (!q("SELECT 1 FROM people WHERE did = ?").get(did) && !["delivery", "dm"].some((kind) => choices.get(did, undefined, kind))) {
        const { entries } = await choices.ask("lookAgain", { did });
        together(() => {
          if (isOld()) return;
          for (const entry of entries.sort((a, b) => isOff(a.value) - isOff(b.value))) {
            // Anything else the ledger has is newer than this. It's noted, so a page
            // from before it can't bring anything back.
            if (entry.kind === "account") choices.takeOver({ did, ...entry, apply: (version) => markDeleted(did, version) });
            if (isDeletedSince(did, entry.version)) continue;
            // We don't have the address, and neither does the ledger.
            if (["account", "address"].includes(entry.kind)) continue;
            choices.takeOver({ did, ...entry, apply: makes[entry.kind]({ did, ...entry }) });
          }
        });
      }
      // Without a way to be reminded, we don't keep which letters they have.
      if (item === undefined || isOld() || !isNew(did, item) || !wanted(did)) {
        await choices.confirm();
        return false;
      }
      const { entries, sends, before: longAgo } = await choices.ask("lookAgain", { did, item });
      together(() => {
        if (isOld() || !isNew(did, item)) return;
        // Finished, with no date. It's only on again if they turn it on.
        const finished = () => {
          const { restore, count } = q("UPDATE office SET count = count + 1 RETURNING restore, count").get();
          q(`INSERT INTO reminders (did, letter, opens_on, time_zone, send_at, done, made_restore, made_count) VALUES (?, ?, '', '', 0, 1, ?, ?)`).run(did, item, restore, count);
        };
        // The daily job can find a deletion too, while we wait.
        if (entries.some(({ version }) => isDeletedSince(did, version))) return;
        for (const entry of entries) choices.takeOver({ did, item, ...entry, apply: () => {} });
        const went = sends.filter(({ status }) => KNOWN.includes(status));
        if (choices.get(did, item, "reminder")?.value === "off" || went.length) finished();
        // So long ago that the ledger can't tell us if it was turned off.
        else if (!entries.length && longAgo !== null && !(keyTime(item, now()) > longAgo)) finished();
        for (const { channel, status, attempt } of went)
          q("INSERT INTO deliveries (did, letter, channel, status, next_try, reason, attempt) VALUES (?, ?, ?, ?, 0, ?, ?)")
            .run(did, item, channel, status, status === "unsure" ? "NoAnswer" : null, attempt);
      });
      await choices.confirm();
      return true;
    },
    // Reminders can be turned on while we wait, after we didn't ask about a letter.
    // So this is checked last, with nothing to wait for before the letter is saved.
    isUnasked: (did, item, asked) => restoreNumber() > 1 && !asked && isNew(did, item) && wanted(did),
  };
}
