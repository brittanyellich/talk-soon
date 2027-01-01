import { createHmac } from "node:crypto";
import { LEDGER_STEPS } from "./ledger-schema.js";
import { prepareSchema } from "./schema.js";
import { isDate, isTimeZone } from "./shared/dates.js";

// A second, small database that remembers what was turned off, deleted or sent,
// so restoring the main one (the office) can't undo it or send anything twice.
// It never gets a letter, a name or an address, and people and letters are only
// kept as keyed hashes.
//
// Every change has a version, [restore number, counter]. The ledger gives out
// the restore number and raises it at each restore. The counter is the office's.
// The newest version wins, in both places.
const DAY = 24 * 60 * 60_000;
export const KEEP_FOR = 31 * DAY;
const KEY_AFTER_LAST = 30 * DAY;
// Longer than the office keeps its note that an account was deleted, which needs
// the old key to be found: see FORGET_DELETED in choices.js.
const KEY_AT_LEAST = 63 * DAY;
// After a new office takes over, how long sending stays off. The lost one had
// the daily counts, and they cover 24 hours.
export const HOLD_FOR = DAY;
// Then, how long to keep what the lost office never confirmed.
const KEEP_LOST_FOR = 365 * DAY;
export const SWITCHES = ["sending", "dms", "agents"];
// What FORCE_OFF holds off. It can only turn things off. A value we don't know
// turns off all of them.
export function forcedOff(value) {
  if (value === undefined || value === null) return [];
  const names = String(value).split(",").map((name) => name.trim()).filter(Boolean);
  return names.length && names.every((name) => SWITCHES.includes(name)) ? names : SWITCHES;
}
// What an office can ask for, with `ask`.
const QUESTIONS = ["state", "record", "look", "lookAll", "confirm", "claim", "finish", "result", "confirmResult", "switches", "setSwitch", "tidy", "report"];

// What each kind of entry can say.
const isOnOff = (value) => value === "on" || value === "off";
const KINDS = {
  account: { check: (value) => value === "deleted" },
  delivery: { check: isOnOff },
  dm: { check: isOnOff },
  // Only that it changed. Never the address.
  address: { check: (value) => value === "changed" || value === "removed" },
  reminder: { item: true, check: (value) => isOnOff(value) || value === "deleted" },
  date: { item: true, check: (value) => isDate(value?.opensOn) && isTimeZone(value.timeZone) },
  agent: { item: true, check: (value) => value === "disconnected" },
};
const STOPS = ["off", "removed", "deleted", "disconnected"];
// On until someone changes it, so nothing is saved here before then.
const STARTS_ON = ["delivery", "reminder", "date"];
// The choice behind each way of sending. Pretend sending has none.
const CHANNELS = { dm: "dm", email: "address", pretend: null };
const RESULTS = ["sent", "not sent", "unsure"];

const isVersion = (v) => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isSafeInteger(n) && n >= 0);
// Above 0 if `a` is newer, 0 if they're the same.
export const compareVersions = (a, b) => a[0] - b[0] || a[1] - b[1];
const isText = (value) => typeof value === "string" && value !== "";

// `key` and `oldKey` make the hashes. The old one is for finding entries made
// before the key was replaced. `forceOff` gives the FORCE_OFF setting, or nothing.
// `reopenWith` gives the REOPEN_WITH_OFFICE setting, or nothing. See `meet`.
export function createLedger({ db, now, key, oldKey, forceOff = () => undefined, reopenWith = () => undefined }) {
  for (const k of [key, oldKey]) if (k !== undefined && !(isText(k) && k.length >= 32)) throw new Error("The ledger's key is missing or too short");
  if (key === undefined) throw new Error("The ledger's key is missing or too short");
  if (key === oldKey) throw new Error("The ledger's two keys are the same");
  prepareSchema(db, LEDGER_STEPS);

  const withKey = (k) => {
    const hash = (label, ...values) => createHmac("sha256", k).update(JSON.stringify([label, ...values])).digest("base64url");
    return {
      id: hash("key").slice(0, 12),
      person: (did) => hash("person", did),
      item: (did, item) => (item === undefined ? "" : hash("item", did, item)),
    };
  };
  const keys = [key, oldKey].filter((k) => k !== undefined).map(withKey);
  const [current] = keys;
  // A key put in use again starts over, or the dates from last time could say
  // the other one can go.
  db.together(() => {
    if (db.get("SELECT key FROM state").key === current.id) return;
    db.run(`INSERT INTO keys (id, since) VALUES (?, ?)
      ON CONFLICT (id) DO UPDATE SET since = excluded.since, gone = NULL`, current.id, now());
    db.run("UPDATE state SET key = ?", current.id);
  });

  const state = () => db.get("SELECT restore, restoring FROM state");
  const versionOf = (row) => [row.restore, row.count];
  // Looks under both keys. Something is only missing if neither has it.
  const find = (table, column) => (did, item, what) =>
    keys.map((k) => db.get(`SELECT * FROM ${table} WHERE person = ? AND item = ? AND ${column} = ?`, k.person(did), k.item(did, item), what))
      .filter(Boolean);
  const findEntries = find("entries", "kind");
  const entryFor = (did, item, kind) =>
    findEntries(did, item, kind).sort((a, b) => compareVersions(versionOf(b), versionOf(a)))[0];
  // What's known about a reminder on one channel. If both keys have something,
  // the one that stops a send counts.
  const sendFor = (did, item, channel) => {
    const found = find("sends", "channel")(did, item, channel);
    return found.find((row) => row.status !== "not sent") ?? found[0];
  };
  const checkWhat = ({ did, item, kind, version }) => {
    if (!Object.hasOwn(KINDS, kind) || !isText(did) || !isVersion(version) || (KINDS[kind].item ? !isText(item) : item !== undefined))
      throw new Error("Not a ledger entry");
  };
  // An entry made with a key we don't have could be an "off" we can't see.
  const keyIsMissing = () => {
    const known = keys.map((k) => k.id);
    return ["entries", "sends"].some((table) => db.all(`SELECT DISTINCT key FROM ${table}`).some((row) => !known.includes(row.key)));
  };

  const forced = () => forcedOff(forceOff());
  const numberOf = (name) => db.get("SELECT number FROM switches WHERE name = ?", name)?.number ?? 0;
  const turn = (name, on, number = numberOf(name)) =>
    db.run(`INSERT INTO switches (name, is_on, changed, number) VALUES (?, ?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET is_on = excluded.is_on, number = excluded.number,
        changed = iif(is_on <> excluded.is_on, excluded.changed, changed)`, name, on ? 1 : 0, now(), number);
  // Saved as off, so taking FORCE_OFF away again doesn't turn anything on.
  const saveForced = () => {
    const names = forced();
    for (const name of names) turn(name, false);
    return names;
  };
  // Until when sending has to stay off after a new office took over, or null.
  const heldUntil = (name) => {
    const { reopened } = db.get("SELECT reopened FROM state");
    return name === "sending" && reopened !== null && now() < reopened + HOLD_FOR ? reopened + HOLD_FOR : null;
  };
  const isOn = (name) => !forced().includes(name) && heldUntil(name) === null && db.get("SELECT is_on FROM switches WHERE name = ?", name)?.is_on === 1;

  // Why a send isn't allowed, or nothing if it is.
  //   paused    a switch is off, or a restore is unfinished. Try later
  //   stale     the office and the ledger don't agree. The daily job settles it
  //   stopped   the person turned it off, or deleted it
  //   handled   another attempt has it, or it's been sent, or might have been
  //   closed    this attempt is already over
  const whyNot = ({ did, item, channel, attempt, restore, made, choices, test }) => {
    const { restore: latest, restoring } = state();
    if (restoring || keyIsMissing() || !isOn("sending") || (channel === "dm" && !isOn("dms"))) return "paused";
    if (restore !== latest) return "stale";
    if (db.get("SELECT 1 FROM closed WHERE attempt = ?", attempt)) return "closed";
    const earlier = sendFor(did, item, channel);
    if (earlier && earlier.status !== "not sent") return "handled";
    const deleted = entryFor(did, undefined, "account");
    const afterDeletion = (version) => !deleted || compareVersions(version, versionOf(deleted)) > 0;
    if (!afterDeletion(made)) return "stopped";
    const needs = [
      ...(channel === "pretend" ? [] : ["delivery", CHANNELS[channel]]),
      ...(test ? [] : ["reminder", "date"]),
    ];
    for (const kind of needs) {
      const entry = entryFor(did, KINDS[kind].item ? item : undefined, kind);
      const choice = choices?.[kind];
      if (choice === null && STARTS_ON.includes(kind)) {
        if (!entry) continue;
        return STOPS.includes(JSON.parse(entry.value)) ? "stopped" : "stale";
      }
      const { version, noted } = choice ?? {};
      if (!isVersion(version)) return "stale";
      if (!afterDeletion(version)) return "stopped";
      // Nothing here is only fine if the office has noted that we once had this
      // exact version. Otherwise the change was never finished.
      if (!entry) {
        if (noted !== true) return "stale";
        continue;
      }
      const order = compareVersions(versionOf(entry), version);
      if (order > 0 && STOPS.includes(JSON.parse(entry.value))) return "stopped";
      if (order !== 0) return "stale";
      if (STOPS.includes(JSON.parse(entry.value))) return "stopped";
    }
  };

  // Every method works on its own, without waiting for anything.
  const ledger = {
    // A ledger belongs to the first office it meets, for good. If that one is
    // lost, a new empty one mustn't take its place: it wouldn't know who had
    // turned what off. Safe to repeat. A ledger that already holds something,
    // but doesn't know whose it is, accepts nobody.
    //
    // The one way to replace a lost office is for us to name the new one in
    // REOPEN_WITH_OFFICE, with FORCE_OFF holding off sending. It has to be empty:
    // one with anything in it isn't new. Nothing here is deleted. The restore
    // number goes up, so what the new office saves is newer than all of it, and
    // every switch is off. Once it's in, the setting does nothing.
    meet(office, { empty = false } = {}) {
      if (!isText(office)) throw new Error("Not an office");
      return db.together(() => {
        const used = ["entries", "sends", "closed"].some((table) => db.get(`SELECT 1 FROM ${table} LIMIT 1`));
        if (!used) db.run("UPDATE state SET office = ? WHERE office IS NULL", office);
        const { office: ours } = db.get("SELECT office FROM state");
        if (ours === office) return true;
        if (!ours || reopenWith() !== office || empty !== true || !forced().includes("sending") || state().restoring) return false;
        for (const name of SWITCHES) turn(name, false, numberOf(name) + 1);
        db.run("UPDATE state SET office = ?, restore = restore + 1, reopened = ?", office, now());
        return true;
      });
    },

    // The only way an office asks for anything else. Whose ledger this is gets
    // checked in the same step as the work, every time, so an office that was
    // replaced can't carry on. Gives `{ answer }`, or `{ closed: true }`.
    ask(office, name, input) {
      if (!QUESTIONS.includes(name)) throw new Error("Not a question");
      if (!isText(office) || db.get("SELECT office FROM state").office !== office) return { closed: true };
      return { answer: this[name](...input) };
    },

    // The restore number for new versions, and if a restore is unfinished.
    // `reopened` is when a new office last took over from a lost one, or null.
    state: () => ({ restore: state().restore, restoring: !!state().restoring, reopened: db.get("SELECT reopened FROM state").reopened }),

    // Saves the latest choice about something. Safe to repeat. Refuses it if
    // something newer is already here, and gives that instead.
    record({ did, item, kind, value, version }) {
      checkWhat({ did, item, kind, version });
      if (!KINDS[kind].check(value)) throw new Error("Not a ledger entry");
      const text = JSON.stringify(kind === "date" ? { opensOn: value.opensOn, timeZone: value.timeZone } : value);
      return db.together(() => {
        if (version[0] !== state().restore) return { saved: false, restore: state().restore };
        const deleted = kind !== "account" && entryFor(did, undefined, "account");
        if (deleted && compareVersions(version, versionOf(deleted)) <= 0) return { saved: false, newer: versionOf(deleted) };
        const entry = entryFor(did, item, kind);
        if (entry) {
          const order = compareVersions(version, versionOf(entry));
          if (order < 0 || (order === 0 && entry.value !== text)) return { saved: false, newer: versionOf(entry) };
          if (order === 0) return { saved: true };
        }
        // Deleting an account removes everything older about that person.
        if (kind === "account")
          for (const k of keys) {
            db.run("DELETE FROM entries WHERE person = ? AND (restore, count) < (?, ?)", k.person(did), ...version);
            db.run("DELETE FROM sends WHERE person = ? AND (made_restore, made_count) <= (?, ?)", k.person(did), ...version);
          }
        for (const k of keys) db.run("DELETE FROM entries WHERE person = ? AND item = ? AND kind = ?", k.person(did), k.item(did, item), kind);
        db.run("INSERT INTO entries (person, item, kind, restore, count, value, key, saved) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          current.person(did), current.item(did, item), kind, ...version, text, current.id, now());
        return { saved: true };
      });
    },

    // What the ledger has about something, or null.
    look({ did, item, kind }) {
      checkWhat({ did, item, kind, version: [0, 0] });
      const entry = entryFor(did, item, kind);
      return entry ? { value: JSON.parse(entry.value), version: versionOf(entry), confirmed: entry.confirmed !== null } : null;
    },

    // The same for many at once, in the same order. For the daily job.
    lookAll: (list) => list.map(ledger.look),

    // The office has saved this exact version, and a note that we have it. Its
    // 31 days start now. `restore` is the number when the office saved it, so a
    // late one from before a restore changes nothing.
    confirm({ did, item, kind, version, restore }) {
      checkWhat({ did, item, kind, version });
      if (restore !== state().restore) return false;
      const entry = entryFor(did, item, kind);
      if (!entry || compareVersions(versionOf(entry), version) !== 0) return false;
      db.run("UPDATE entries SET confirmed = ? WHERE person = ? AND item = ? AND kind = ? AND confirmed IS NULL", now(), entry.person, entry.item, kind);
      return true;
    },

    // Asks to send one reminder, right before it's handed over. Checked and
    // saved as "trying" in one step. Anything but `ok: true` means don't send.
    //   made      the version of the office's row for this reminder
    //   choices   { delivery, dm or address, reminder, date }, each with the
    //             office's `version`, and `noted` if it knows we've had it.
    //             null for one that starts on, if the office can prove it's
    //             never been changed. Not for one that's missing or unfinished
    //   test      an admin's test letter, which has no choices of its own
    claim({ did, item, channel, attempt, restore, made, choices, test = false }) {
      if (!isText(did) || !isText(item) || !isText(attempt) || !Object.hasOwn(CHANNELS, channel) || !isVersion(made)) throw new Error("Not a send");
      if (channel === "pretend" && !test) throw new Error("Only tests can be pretend");
      return db.together(() => {
        saveForced();
        const why = whyNot({ did, item, channel, attempt, restore, made, choices, test });
        if (why) return { ok: false, why };
        for (const k of keys) db.run("DELETE FROM sends WHERE person = ? AND item = ? AND channel = ?", k.person(did), k.item(did, item), channel);
        db.run("INSERT INTO sends (person, item, channel, attempt, restore, made_restore, made_count, status, key, saved) VALUES (?, ?, ?, ?, ?, ?, ?, 'trying', ?, ?)",
          current.person(did), current.item(did, item), channel, attempt, restore, ...made, current.id, now());
        return { ok: true };
      });
    },

    // How an attempt went. Only for the attempt that's "trying", so a late
    // answer can't change a newer one. True if it's saved, now or already. False
    // if it never will be: asking again won't help.
    // "not sent" also works for an attempt we never saw: it can't start after.
    finish({ did, item, channel, attempt, restore, status }) {
      if (!isText(did) || !isText(item) || !isText(attempt) || !Object.hasOwn(CHANNELS, channel) || !RESULTS.includes(status)) throw new Error("Not a result");
      return db.together(() => {
        if (restore !== state().restore) return false;
        const rows = find("sends", "channel")(did, item, channel);
        const row = rows.find((r) => r.attempt === attempt);
        if (row && row.status !== "trying") return row.status === status;
        if (row) db.run("UPDATE sends SET status = ?, saved = ? WHERE person = ? AND item = ? AND channel = ?", status, now(), row.person, row.item, channel);
        else if (status !== "not sent") return false;
        if (status === "not sent") db.run("INSERT INTO closed (attempt, saved) VALUES (?, ?) ON CONFLICT DO NOTHING", attempt, now());
        return true;
      });
    },

    // What's known about a reminder on one channel, or null.
    result({ did, item, channel }) {
      const row = sendFor(did, item, channel);
      return row ? { status: row.status, attempt: row.attempt, restore: row.restore } : null;
    },

    // The office has saved how this attempt went.
    confirmResult({ did, item, channel, attempt, restore }) {
      if (restore !== state().restore) return false;
      const row = find("sends", "channel")(did, item, channel).find((r) => r.attempt === attempt && r.status !== "trying");
      if (row) db.run("UPDATE sends SET confirmed = ? WHERE person = ? AND item = ? AND channel = ? AND confirmed IS NULL", now(), row.person, row.item, channel);
      const closed = db.get("UPDATE closed SET confirmed = coalesce(confirmed, ?) WHERE attempt = ? RETURNING 1", now(), attempt);
      return !!(row || closed);
    },

    // Each switch, and if FORCE_OFF is holding it off. A new ledger has them all off.
    switches() {
      const held = saveForced();
      return Object.fromEntries(SWITCHES.map((name) => {
        const row = db.get("SELECT is_on, changed FROM switches WHERE name = ?", name);
        return [name, { on: isOn(name), number: numberOf(name), changed: row?.changed ?? null, forced: held.includes(name), until: heldUntil(name) }];
      }));
    },

    // Gives whether it's on now, and the number of the newest change. Anything
    // that isn't newer changes nothing, so it's safe to repeat. Stays off while
    // FORCE_OFF says so, during a restore, or for a day after reopening.
    setSwitch(name, on, number = numberOf(name) + 1) {
      if (!SWITCHES.includes(name) || typeof on !== "boolean" || !Number.isSafeInteger(number) || number < 1) throw new Error("Not a switch");
      return db.together(() => {
        saveForced();
        if (number > numberOf(name)) turn(name, on && !forced().includes(name) && !state().restoring && heldUntil(name) === null, number);
        return { on: isOn(name), number: numberOf(name) };
      });
    },

    // For the daily job. Removes what was confirmed more than 31 days ago, and
    // notes when the last entry made with an old key went.
    tidy() {
      db.together(() => {
        if (state().restoring) return;
        for (const table of ["entries", "sends", "closed"]) db.run(`DELETE FROM ${table} WHERE confirmed <= ?`, now() - KEEP_FOR);
        const { reopened } = db.get("SELECT reopened FROM state");
        if (reopened !== null && reopened <= now() - KEEP_LOST_FOR)
          for (const table of ["entries", "sends", "closed"]) db.run(`DELETE FROM ${table} WHERE confirmed IS NULL AND saved <= ?`, reopened);
        for (const { id, gone } of db.all("SELECT id, gone FROM keys WHERE id <> ?", current.id)) {
          const used = ["entries", "sends"].some((table) => db.get(`SELECT 1 FROM ${table} WHERE key = ? LIMIT 1`, id));
          if (used ? gone !== null : gone === null) db.run("UPDATE keys SET gone = ? WHERE id = ?", used ? null : now(), id);
        }
      });
    },

    // For Admin: what the office hasn't confirmed, and if the old key can go.
    // What a lost office left isn't counted: nobody will ever confirm most of it.
    report() {
      const { reopened } = db.get("SELECT reopened FROM state");
      const count = (sql, ...values) => db.get(`SELECT count(*) AS n FROM ${sql}`, ...values).n;
      const waiting = (before) =>
        ["entries", "sends", "closed"].reduce((n, table) => n + count(`${table} WHERE confirmed IS NULL AND saved <= ? AND saved > ?`, before, reopened ?? -1), 0);
      const replaced = db.get("SELECT since FROM keys WHERE id = ?", current.id).since;
      return {
        unconfirmed: waiting(now()),
        unconfirmedForADay: waiting(now() - DAY),
        keyIsMissing: keyIsMissing(),
        oldKeys: db.all("SELECT id, gone FROM keys WHERE id <> ? ORDER BY since", current.id).map(({ id, gone }) => ({
          id,
          left: count("entries WHERE key = ?", id) + count("sends WHERE key = ?", id),
          lastWent: gone,
          canGo: gone !== null && now() >= Math.max(gone + KEY_AFTER_LAST, replaced + KEY_AT_LEAST),
        })),
      };
    },
  };
  return ledger;
}
