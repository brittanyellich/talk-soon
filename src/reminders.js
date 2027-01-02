import { createHash, createHmac, randomBytes } from "node:crypto";
import { goneForGood } from "./bounces.js";
import { createChoices } from "./choices.js";
import * as emails from "./emails.js";
import { compareVersions, SWITCHES } from "./ledger.js";
import { MOST_WAITING, countConfirmation, countNote, countedNow, createSendLimits, tidyConfirmations } from "./limits.js";
import { createPutBack } from "./put-back.js";
import { prepareSchema } from "./schema.js";
import { isDate, isTimeZone, localDate, nudgeAt } from "./shared/dates.js";
import { createSwitches } from "./switches.js";
import { UNSUBSCRIBE } from "./unsubscribe.js";

const MINUTE = 60_000;
const RETRY_AFTER = [1, 10, 60, 360].map((n) => n * MINUTE);
// When there's no clear answer, look for the message right away, then after
// each of these, counted from when the last look was due. If it never turns up, it stays "unsure" and isn't sent again:
// not finding a message doesn't prove that it wasn't sent.
const CHECK_AGAIN = [10, 60].map((n) => n * MINUTE);
// The most to do in one run. The rest is due straight away, in the next one.
const SENDS = 40;
const CHECKS = 10;
// How long to wait if the ledger says no for now, doesn't agree with us, or
// doesn't answer.
const PAUSED = 10 * MINUTE;
const DISAGREED = 60 * MINUTE;
// A sender can say that its service can't send anything for a while, and how long
// to wait. Whatever it says, we try again within a day.
const LONGEST_WAIT = 24 * 60 * MINUTE;
// If this many different people are refused in a row, it's probably about our own
// account. All DMs then wait for this long.
const SEVERAL = 3;
const SEVERAL_WAIT = 60 * MINUTE;
// One that had already used its last try can come back for this long.
const COME_BACK = 24 * 60 * MINUTE;
const RECHECK = 48 * 60 * MINUTE;
const CONFIRM_FOR = 24 * 60 * MINUTE;
export const TEST_DELAY = 5 * MINUTE;
const CHANNELS = ["dm", "email"];
// A finished reminder keeps only its letter key, so it can't be set again by
// accident. Test letters keep their time, to show in the admin's list.
const DONE = `done = 1, opens_on = '', time_zone = '',
  send_at = CASE test WHEN 1 THEN send_at ELSE 0 END`;
const hash = (token) => createHash("sha256").update(token).digest("hex");

export class ReminderError extends Error {
  constructor(status, message, code, version) {
    super(message);
    this.status = status;
    if (code) this.code = code;
    if (version) this.version = version;
  }
}

// Knows who to nudge, how, when, and which letter. Never given letter text.
//
// `senders` holds the ways this site can send: `dm`, `email`, both or neither.
// One that isn't there is off. Nobody can turn it on, and what's due ends
// without being sent. What people chose before stays, in case it comes back.
//
// `ledger` has to agree before anything is sent. See choices.js.
//
// `keyed(label, value)` gives a keyed hash, and always the same one. The limits
// on sending use it. `keyedBefore` is the same with the key from before, if it was
// replaced. `emailsPerDay` is the email service's limit, and `dmsPerDay`
// is the most DMs this site sends in a day.
// For `forceOff` and `startOn`, see switches.js.
// `canReach(channel, to, did)` says whether this site may send to a DID or an address
// at all. `did` is whose message it is. Online, it has to be given.
// `leaves(did)` runs in the same step as saving that someone asked to be deleted.
// `deleted(did)` runs in the same step as a deletion someone asked for, unless
// they've chosen something newer since.
export function createReminders({
  db,
  now,
  ledger,
  senders: { dm, email } = {},
  appUrl,
  keyed,
  keyedBefore,
  emailsPerDay,
  dmsPerDay,
  sendingDomain,
  forceOff,
  startOn,
  canReach,
  deleted = () => {},
  leaves = () => {},
  log = () => {},
}) {
  // A problem writing the log must never look like a failed send.
  const note = (text) => {
    try {
      log(text);
    } catch {}
  };
  // Better not to start than to find out when a letter is due.
  const online = new URL(emails.link(`${appUrl}/`)).protocol === "https:";
  if (online && (dm || email) && !keyed) throw new Error("Sending needs a key for its limits");
  if (!canReach) {
    if (online && (dm || email)) throw new Error("Say who can be reached");
    canReach = () => true;
  }
  // If it can't be checked, the answer is no.
  const reaches = (channel, to, did) => {
    try {
      return channel === "pretend" || canReach(channel, to, did) === true;
    } catch {
      return false;
    }
  };
  if (!keyed) {
    const key = randomBytes(32); // On one computer, it's fine to start again.
    keyed = (label, value) => createHmac("sha256", key).update(`${label}\n${value}`).digest("hex");
  }
  const canSend = { dm: !!dm, email: !!email };
  // A site that can't send still has Admin's test letters. They go to this,
  // which does nothing, so they can't reach anyone.
  const pretend = !dm && !email && { send: ({ askLedger }) => askLedger(), find: async () => true };
  const senders = { ...(dm && { dm }), ...(email && { email }), ...(pretend && { pretend }) };
  prepareSchema(db);
  const { together } = db;
  const choices = createChoices({ db, now, ledger, opened: () => switches.open() });
  const switches = createSwitches({ db, now, forceOff, startOn, ask: (...question) => choices.ask(...question) });
  const limits = createSendLimits({ db, now, hash: keyed, dmsPerDay, emailsPerDay });
  const q = (sql) => ({
    get: (...values) => db.get(sql, ...values),
    all: (...values) => db.all(sql, ...values),
    run: (...values) => db.run(sql, ...values),
  });
  const person = (did) => q("SELECT * FROM people WHERE did = ?").get(did);
  // Someone who has asked to be deleted has a row in `leaving` until that's done.
  // Until then nothing is sent to them, and nothing about them changes.
  const leavingAs = (did) => q("SELECT restore, count FROM leaving WHERE did = ?").get(did);
  const isLeaving = (did) => !!leavingAs(did);

  const settings = (did) => {
    const p = person(did);
    return {
      chosen: !!p,
      // Nothing goes out while they're leaving, so it doesn't say so.
      delivery: !isLeaving(did) && (p ? !!p.delivery : true),
      dm: !!p?.dm,
      email: p?.email ?? null,
      emailConfirmed: !!p?.confirmed,
    };
  };
  // Where to send, or null if the person has turned this off.
  const addressOf = ({ did, channel }) => {
    if (isLeaving(did)) return null;
    if (channel === "pretend") return did;
    const p = person(did);
    if (!p?.delivery) return null;
    if (channel === "dm") return p.dm ? did : null;
    return p.confirmed ? p.email : null;
  };
  // Whether this person chose any way to be nudged. If not, the server has no
  // reason to know about their letters.
  const wanted = (did) => CHANNELS.some((channel) => addressOf({ did, channel }));
  // Whether one of those works here.
  const reachable = (did) => CHANNELS.some((channel) => senders[channel] && addressOf({ did, channel }));
  // A DM that failed can still come back for a day (see canComeBack). Once it's
  // turned off, or the letter is read or deleted, it can't, even if that changes
  // again. Its refusals still count: they may be about our own account.
  const neverAgain = (where, ...values) =>
    q(`UPDATE deliveries SET over = 1, next_try = CASE status WHEN 'failed' THEN 0 ELSE next_try END
       WHERE ${where} AND (status IN ('sending', 'stopping', 'failed') OR (status = 'reporting' AND outcome = 'failed'))`).run(...values);
  // Run after any change to someone's choices. Stops what they turned off, for
  // good: turning it back on later doesn't revive a nudge from before. If
  // nothing is left on, it also forgets the letters still waiting. The app adds
  // future ones back when the person turns a reminder on again.
  const tidy = (did) => {
    for (const channel of CHANNELS) {
      if (addressOf({ did, channel })) continue;
      neverAgain("did = ? AND channel = ?", did, channel);
      q("UPDATE deliveries SET status = 'off' WHERE did = ? AND channel = ? AND status = 'pending'")
        .run(did, channel);
      // Already on its way out. It may arrive, but it won't be tried again.
      q("UPDATE deliveries SET status = 'stopping' WHERE did = ? AND channel = ? AND status = 'sending'")
        .run(did, channel);
      q("UPDATE deliveries SET outcome = 'off' WHERE did = ? AND channel = ? AND status = 'reporting' AND outcome = 'pending'")
        .run(did, channel);
    }
    if (wanted(did)) return;
    q("DELETE FROM reminders WHERE did = ? AND done = 0 AND test = 0").run(did);
    // Pretend ones don't depend on what they chose.
    if (!pretend) q(`UPDATE reminders SET ${DONE} WHERE did = ? AND done = 0`).run(did);
  };
  // An address nobody confirmed may be a stranger's. Don't keep it.
  const dropUnconfirmed = () =>
    q(`UPDATE people SET email = NULL, token = NULL, token_ends = NULL, unsubscribe = NULL, email_since = NULL
       WHERE confirmed = 0 AND token_ends <= ?`).run(now());

  // What's in the unsubscribe link of every email to an address. Made when it's
  // confirmed, and the same until it goes. Saved as it is, because each email needs
  // it. All it can do is remove the address.
  const unsubscribeToken = (did) =>
    q("UPDATE people SET unsubscribe = coalesce(unsubscribe, ?) WHERE did = ? AND confirmed = 1 RETURNING unsubscribe")
      .get(randomBytes(32).toString("base64url"), did).unsubscribe;

  // Databases from before finished reminders lost their dates, or from when an
  // address only got its unsubscribe link with its first reminder.
  together(() => {
    q(`UPDATE reminders SET ${DONE} WHERE done = 1`).run();
    dropUnconfirmed();
    for (const { did } of q("SELECT did FROM people WHERE confirmed = 1 AND unsubscribe IS NULL").all()) unsubscribeToken(did);
    for (const { did } of q("SELECT did FROM people").all()) tidy(did);
  });

  // Requests that are still arriving or waiting for something. Each one notes
  // what was turned off or deleted meanwhile, so an older request can't undo it.
  const waiting = new Set();
  // Accounts being deleted right now. What starts before that's done counts as
  // older, because nobody has seen the answer yet.
  const deleting = new Map();
  const during = async (did, work) => {
    const stopped = new Set(deleting.has(did) || isLeaving(did) ? ["account"] : []);
    // To ask after every wait. An account being deleted ends everything: "account"
    // is when they ask for that, and "deleted" is when it's done. The daily job can
    // do that too, much later.
    const undone = (...what) => ["account", "deleted", ...what].some((w) => stopped.has(w));
    const request = { did, stopped, undone };
    waiting.add(request);
    try {
      return await work(request);
    } finally {
      waiting.delete(request);
    }
  };
  const stillLeaving = () => new ReminderError(503, "We couldn't finish deleting your account just now. We'll keep trying until it's done, and won't send you any more reminders.", "Leaving");
  // Goes up when a deletion starts and when it's done, so anything that waited
  // meanwhile can tell, even after the row is gone.
  const deletions = new Map();
  const deletionsOf = (did) => deletions.get(did) ?? 0;
  const countDeletion = (did) => deletions.set(did, deletionsOf(did) + 1);
  // While they're still waiting to hear about the deletion itself, we don't know
  // that it couldn't be finished.
  const checkLeaving = (did) => {
    if (isLeaving(did)) throw deleting.has(did) ? changedMeanwhile() : stillLeaving();
  };
  // The version for a change someone asks for. An account being deleted ends the
  // request. Without this, one from before could get a newer version than the
  // deletion, and leave something behind.
  const versionFor = async (did, get = choices.version, letter = undefined) => {
    const before = deletionsOf(did);
    checkLeaving(did);
    const asked = putBack.wasRestored() && (await putBack.comeBack(did, letter));
    const version = await get();
    checkLeaving(did);
    if (deletionsOf(did) !== before) throw changedMeanwhile();
    return letter === undefined ? version : { versions: version, asked };
  };
  // For a change to a letter. That one is looked up too, if it's new here: see
  // put-back.js. Right after waiting for this, checkAsked has to be next.
  const versionsFor = (did, letter) => versionFor(did, choices.versions, letter);
  const checkAsked = (did, letter, asked) => {
    if (putBack.isUnasked(did, letter, asked)) throw changedMeanwhile();
  };
  const stopped = (did, what) => {
    for (const request of waiting) if (request.did === did) request.stopped.add(what);
  };
  const count = (name) => {
    const day = new Date(now());
    day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7)); // Monday
    q(`INSERT INTO totals (week, name, count) VALUES (?, ?, 1)
       ON CONFLICT (week, name) DO UPDATE SET count = count + 1`)
      .run(day.toISOString().slice(0, 10), name);
  };
  const checkLetter = (letter) => {
    if (typeof letter !== "string" || !/^([2-7a-z]{13}|[2-7a-z]{26})$/.test(letter))
      throw new ReminderError(400, "That isn't a letter key.");
  };
  // Takes away deliveries for letters that are gone, unless one is on its way
  // out. That one goes once the ledger knows how it went.
  const tidyDeliveries = (did, letter) =>
    q(`DELETE FROM deliveries WHERE did = ? AND letter = ? AND status NOT IN ('sending', 'stopping', 'reporting')
       AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.did = deliveries.did AND r.letter = deliveries.letter)`).run(did, letter);
  // Ends whatever is on its way out for one letter. It may still arrive, but it
  // won't be tried again.
  const stopLetter = (did, letter) => {
    neverAgain("did = ? AND letter = ?", did, letter);
    q("UPDATE deliveries SET status = 'stopping' WHERE did = ? AND letter = ? AND status = 'sending'").run(did, letter);
    q("UPDATE deliveries SET outcome = 'off' WHERE did = ? AND letter = ? AND status = 'reporting' AND outcome = 'pending'").run(did, letter);
  };
  const takeAway = (did, letter) => {
    q("DELETE FROM reminders WHERE did = ? AND letter = ?").run(did, letter);
    stopLetter(did, letter);
    tidyDeliveries(did, letter);
  };
  // Saves how one attempt went. Does nothing if that attempt is already over,
  // so a late answer can't change a newer one.
  // `heard` is for an attempt the ledger has the result of. It's told we saved it
  // too, and that's put on the list in the same step, so neither happens alone.
  const finish = (row, status, reason = null, next = 0, heard = null) =>
    together(() => {
      if (heard) choices.later("confirmResult", heard);
      // Turned off while it was being sent, so don't try again. This holds even
      // if it was turned back on since.
      if (status === "pending") {
        const saved = q("SELECT status, outcome FROM deliveries WHERE did = ? AND letter = ? AND channel = ?")
          .get(row.did, row.letter, row.channel);
        if (saved?.status === "stopping" || saved?.outcome === "off" || !addressOf(row)) [status, next] = ["off", 0];
      }
      // When it failed, for a day. See canComeBack.
      if (status === "failed") next = now();
      const saved = q(`UPDATE deliveries SET status = ?, reason = ?, next_try = CASE WHEN over = 1 THEN 0 ELSE ? END, outcome = NULL, retry_at = NULL,
           due = CASE ? WHEN 'pending' THEN due END
         WHERE did = ? AND letter = ? AND channel = ? AND attempt IS ?
           AND status IN ('sending', 'stopping', 'reporting') RETURNING 1`).get(
        status, reason, next, status, row.did, row.letter, row.channel, row.attempt);
      if (!saved) return;
      // The letter moved to a later day while this was on its way out. If it
      // wasn't sent, the new day starts fresh. Otherwise that was the reminder.
      if (q("SELECT 1 FROM reminders WHERE did = ? AND letter = ? AND done = 0").get(row.did, row.letter)) {
        if (status === "off" || status === "failed") q("DELETE FROM deliveries WHERE did = ? AND letter = ? AND channel = ?").run(row.did, row.letter, row.channel);
        else if (status !== "pending") q(`UPDATE reminders SET ${DONE} WHERE did = ? AND letter = ?`).run(row.did, row.letter);
      }
      tidyDeliveries(row.did, row.letter);
      if (row.test) return;
      if (status === "sent") count(`sent_${row.channel}`);
      if (status === "failed" || status === "unsure") count(status);
    });
  // Once we know how an attempt went, the ledger hears it first. What we know is
  // saved before asking, so neither a crash nor a ledger that doesn't answer
  // can lose it, and no new attempt starts before the ledger has it.
  const aboutSend = ({ did, letter, channel, attempt }) =>
    ({ did, item: letter, channel, attempt, restore: q("SELECT restore FROM office").get().restore });
  async function report(row, outcome, reason = null, retryAt = null) {
    const saved = q(`UPDATE deliveries SET outcome = CASE WHEN status = 'stopping' AND ? = 'pending' THEN 'off' ELSE ? END,
        status = 'reporting', reason = ?, retry_at = ?, next_try = ?
      WHERE did = ? AND letter = ? AND channel = ? AND attempt IS ? AND status IN ('sending', 'stopping') RETURNING *`)
      .get(outcome, outcome, reason, retryAt, now(), row.did, row.letter, row.channel, row.attempt);
    if (saved) await tell(saved);
  }
  async function tell(row) {
    const status = ["sent", "unsure"].includes(row.outcome) ? row.outcome : "not sent";
    let saved = false;
    try {
      // An attempt from before attempts had IDs was never in the ledger.
      saved = row.attempt !== null && (await choices.ask("finish", { ...aboutSend(row), status }));
      if (!saved && status === "not sent" && row.attempt !== null) throw new Error("Not saved");
    } catch {
      q("UPDATE deliveries SET next_try = ? WHERE did = ? AND letter = ? AND channel = ? AND attempt IS ? AND status = 'reporting'")
        .run(now() + PAUSED, row.did, row.letter, row.channel, row.attempt);
      return;
    }
    // It may have been turned off while we were asking.
    const { outcome } = q("SELECT outcome FROM deliveries WHERE did = ? AND letter = ? AND channel = ? AND attempt IS ?")
      .get(row.did, row.letter, row.channel, row.attempt) ?? row;
    finish(row, outcome ?? row.outcome, row.reason, row.retry_at ?? 0, saved ? aboutSend(row) : null);
    if (saved) await choices.confirm();
  }
  // A letter whose moment has passed is saved as finished, with no date.
  // `version` is for a new reminder. One that's already here keeps its own.
  const save = (did, letter, { opensOn, timeZone }, version) => {
    const at = nudgeAt({ opensOn, timeZone });
    const late = at <= now();
    q(`INSERT INTO reminders (did, letter, opens_on, time_zone, send_at, done, made_restore, made_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (did, letter) DO UPDATE SET opens_on = excluded.opens_on,
         time_zone = excluded.time_zone, send_at = excluded.send_at,
         done = excluded.done WHERE test = 0`).run(
      did, letter, late ? "" : opensOn, late ? "" : timeZone, late ? 0 : at, late ? 1 : 0, ...version);
  };
  // Letters that count as waiting: their day hasn't come, or it has and the
  // reminder hasn't gone out, or they're moving to a new day. The last two can
  // start waiting again, so they keep their place. So does a DM that failed but
  // can still get its tries back: see canComeBack.
  const WAITING = `test = 0 AND (done = 0 OR moving IS NOT NULL OR EXISTS (SELECT 1 FROM deliveries d
    WHERE d.did = reminders.did AND d.letter = reminders.letter AND (d.status IN ('pending', 'sending', 'stopping', 'reporting')
      OR (d.status = 'failed' AND d.refused > 0 AND d.next_try > 0))))`;
  const room = (did) =>
    Math.max(0, MOST_WAITING - q(`SELECT count(*) AS n FROM reminders WHERE did = ? AND ${WAITING}`).get(did).n);
  // One that's already waiting, or whose moment has passed, doesn't need room.
  const fits = (did, letter, when) => room(did) > 0 || nudgeAt(when) <= now() ||
    !!q(`SELECT 1 FROM reminders WHERE did = ? AND letter = ? AND ${WAITING}`).get(did, letter);
  // After an account is deleted, nothing here says what was in it. If they come
  // back, a tab from before could add it again. So we keep that it was deleted,
  // with only a keyed hash of who it was. It's saved with the key we have now, and
  // looked up with the one from before too.
  const deletedAs = (did, hash = keyed) => hash("deleted account", did);
  const notedDeletions = (did) => [keyed, keyedBefore].filter(Boolean).map((hash) => choices.get(deletedAs(did, hash), undefined, "reread"));
  const versionsIn = (rows) => rows.filter(Boolean).map(({ restore, count }) => [restore, count]);
  // The versions of what we have for one letter.
  const saved = (did, letter) => versionsIn([
    q("SELECT made_restore AS restore, made_count AS count FROM reminders WHERE did = ? AND letter = ?").get(did, letter),
    choices.get(did, letter, "reminder"), choices.get(did, letter, "date")]);
  // And of changes that what we have may not show: one that's still on its way, a
  // move we never heard back about, which the ledger may have, and what was noted.
  const notSaved = (did, letter) => [...choices.onTheirWay(did, letter), ...versionsIn([
    q("SELECT (SELECT restore FROM office) AS restore, moving AS count FROM reminders WHERE did = ? AND letter = ? AND moving IS NOT NULL").get(did, letter),
    choices.get(did, letter, "reread"), ...notedDeletions(did)])];
  // Whether one of those is newer, and could still replace what we have.
  const mayChange = (did, letter) => {
    const ours = saved(did, letter).sort(compareVersions).at(-1);
    return notSaved(did, letter).some((other) => compareVersions(other, ours) > 0);
  };
  // We can't see whether a letter still exists, or what its date is. So someone
  // who wants to change what we have, or bring back what was deleted, first gets
  // the number of the newest change we know of. Then they read the letter, and
  // ask again with that number. If anything changed since, they're refused again.
  // Without this, a tab left open for hours could bring back a deleted letter's
  // reminder, or an old date. `seen` is the number they have, or null.
  const checkSeen = (did, letter, seen) => {
    if (seen === undefined) return; // One of our own.
    const newest = [...saved(did, letter), ...notSaved(did, letter)].sort(compareVersions).at(-1)?.join(".");
    if (newest && seen !== newest) throw new ReminderError(409, "This letter was changed somewhere else. Reload the page and try again.", "LetterChanged", newest);
  };
  const full = () => new ReminderError(409, `You already have ${MOST_WAITING} letters waiting with reminders, and that's the most we can keep.`, "TooManyReminders");
  // Whether a letter's reminder already went out, or may have.
  const wentOut = (did, letter) =>
    q("SELECT status, outcome FROM deliveries WHERE did = ? AND letter = ?").all(did, letter).some(({ status, outcome }) =>
      ["sent", "unsure"].includes(status) || (status === "reporting" && ["sent", "unsure"].includes(outcome)));
  // For a letter that's getting a new day after its old one came. Ends whatever
  // is left from the old day. False if the reminder already went out, or may have.
  const endOldDay = (did, letter) => {
    const over = wentOut(did, letter);
    stopLetter(did, letter);
    if (over) q("UPDATE deliveries SET status = 'off' WHERE did = ? AND letter = ? AND status = 'pending'").run(did, letter);
    else q("DELETE FROM deliveries WHERE did = ? AND letter = ? AND status IN ('pending', 'off', 'failed')").run(did, letter);
    return !over;
  };
  // A sender does everything it has to wait for, then `askLedger`, then checks
  // `stillAllowed` and hands the message over straight away, without waiting in
  // between. If it never asks, it's never allowed.
  const permission = (row, to) => {
    const kinds = ["delivery", row.channel === "email" ? "address" : row.channel];
    const made = () => q("SELECT made_restore, made_count FROM reminders WHERE did = ? AND letter = ?").get(row.did, row.letter);
    const told = () => Object.fromEntries([
      ...(row.channel === "pretend" ? [] : kinds.map((kind) => [kind, choices.told(row.did, undefined, kind)])),
      ...(row.test ? [] : ["reminder", "date"].map((kind) => [kind, choices.told(row.did, row.letter, kind)])),
    ]);
    // Everything that has to stay the same while we wait.
    const all = () => JSON.stringify([made() ?? null, Object.entries(told()).map(([kind, choice]) => [kind, choice?.version ?? null]), addressOf(row) === to]);
    // Different if anything is paused from here on, even if it's on again.
    const mark = switches.mark(row.channel);
    // What the ledger said: nothing yet, "no answer", "yes", or why not.
    const asked = { answer: null, before: null };
    const stillAllowed = () =>
      asked.answer === "yes" && mark !== null && switches.mark(row.channel) === mark && !isWaiting(row.channel) && all() === asked.before && addressOf(row) === to && reaches(row.channel, to, row.did) &&
      !!q(`SELECT 1 FROM deliveries WHERE did = ? AND letter = ? AND channel = ?
           AND attempt = ? AND status = 'sending'`).get(row.did, row.letter, row.channel, row.attempt);
    const stop = () => Object.assign(new Error("Stopped"), { stopped: true });
    return {
      asked,
      stillAllowed,
      async askLedger() {
        const from = made();
        if (!from || asked.answer) throw stop();
        asked.before = all();
        asked.answer = "no answer";
        try {
          const { ok, why } = await choices.ask("claim", {
            ...aboutSend(row), made: [from.made_restore, from.made_count], choices: told(), test: !!row.test,
          });
          asked.answer = ok === true ? "yes" : why;
        } catch {}
        if (!stillAllowed()) throw stop();
      },
    };
  };
  const uncount = (row) =>
    q("UPDATE deliveries SET tries = tries - 1 WHERE did = ? AND letter = ? AND channel = ? AND attempt IS ?")
      .run(row.did, row.letter, row.channel, row.attempt);
  // Back in the queue, as if it hadn't been tried.
  const waitFor = (row, time) => {
    uncount(row);
    finish(row, "pending", null, now() + time);
  };
  // What to do about an attempt the ledger didn't allow, or that stopped itself.
  async function notAllowed(row, answer) {
    // It may have a yes from the ledger, or get one late. Close it there first.
    // With a yes, something changed meanwhile. If it was turned off, that's the
    // end of it. If a choice was only saved again, it can have another try.
    if (answer === "yes" || answer === "no answer") {
      uncount(row);
      return report(row, "pending", null, now() + PAUSED);
    }
    if (answer === "paused") await switches.check().catch(() => {});
    if (answer === "paused" || answer === "closed") return waitFor(row, PAUSED);
    if (answer === "stale") return waitFor(row, DISAGREED);
    if (answer !== "handled") return finish(row, "off");
    // The ledger knows of another attempt, and we don't. Take its word for it.
    try {
      const before = await choices.ask("result", aboutSend(row));
      if (!before || before.status === "not sent") return waitFor(row, PAUSED);
      const other = { ...aboutSend(row), attempt: before.attempt, restore: before.restore };
      if (before.status === "trying") await choices.ask("finish", { ...other, status: "unsure" });
      finish(row, before.status === "sent" ? "sent" : "unsure", before.status === "sent" ? null : "NoAnswer", 0, other);
      await choices.confirm();
    } catch {
      waitFor(row, PAUSED);
    }
  }
  // A service can be unable to send anything for a while: it has a daily limit,
  // say, or our account is suspended. That isn't about one reminder, so the whole
  // channel waits and no try is used up. True if the problem was one of those.
  const hold = (channel, { refused, wait, code }) => {
    if (!refused || !Number.isFinite(wait) || wait <= 0) return false;
    const until = now() + Math.min(Math.max(wait, MINUTE), LONGEST_WAIT);
    q(`INSERT INTO waits (channel, until, reason) VALUES (?, ?, ?)
       ON CONFLICT (channel) DO UPDATE SET until = excluded.until, reason = excluded.reason
       WHERE excluded.until > waits.until`).run(channel, until, code ?? "Failed");
    note(`${channel}: waiting until ${new Date(until).toISOString()} (${code ?? "Failed"})`);
    return true;
  };
  // Whether a DM that had failed may still be tried again, now that the refusals
  // look like they were about our account. Not if the letter was read, deleted,
  // turned off or moved since, or if the email went out or may have.
  const canComeBack = (row) =>
    !row.over && row.next_try > now() - COME_BACK && !!addressOf(row) &&
    !!q("SELECT 1 FROM reminders WHERE did = ? AND letter = ? AND done = 1").get(row.did, row.letter) &&
    !["off", "deleted"].includes(choices.get(row.did, row.letter, "reminder")?.value) &&
    !q(`SELECT 1 FROM deliveries WHERE did = ? AND letter = ? AND channel <> 'dm'
        AND (status IN ('sent', 'unsure', 'sending', 'stopping') OR outcome IN ('sent', 'unsure'))`).get(row.did, row.letter);
  // For a DM that was refused in a way that may be about the person or about our
  // own account. If several people in a row get one, all DMs wait, and those
  // reminders get their tries back. Gives when they can go again, or null.
  //
  // What was due before then goes first. Once anyone's DM goes out, it wasn't
  // about our account, so these reminders can't make everyone wait again.
  const refusedDm = (row) =>
    together(() => {
      q(`UPDATE deliveries SET refused = refused + 1, refused_turn = turn
         WHERE did = ? AND letter = ? AND channel = 'dm' AND attempt IS ? AND excused < 2`).run(row.did, row.letter, row.attempt);
      const all = q("SELECT * FROM deliveries WHERE channel = 'dm' AND refused > 0 ORDER BY refused_turn").all();
      if (new Set(all.map(({ did }) => did)).size < SEVERAL) return null;
      hold("dm", { refused: true, wait: SEVERAL_WAIT, code: "SeveralRefused" });
      const { until } = q("SELECT until FROM waits WHERE channel = 'dm'").get();
      // In the order they were refused, so the same people aren't always first.
      // None of them goes before the wait is over.
      for (const [i, one] of all.entries()) {
        const turn = until - (all.length - 1 - i);
        let { status, outcome, next_try, retry_at, due } = one;
        if (status === "reporting" && ["pending", "failed"].includes(outcome)) {
          // The ledger hasn't heard yet. What happens next is saved for after.
          if (outcome === "failed" && canComeBack(one)) outcome = "pending";
          retry_at = turn;
        } else if (status === "pending") next_try = turn;
        else if (status === "failed" && canComeBack(one)) [status, next_try, due] = ["pending", turn, now()];
        q(`UPDATE deliveries SET tries = tries - refused, refused = 0, excused = 1,
             status = ?, outcome = ?, next_try = ?, retry_at = ?, due = ?
           WHERE did = ? AND letter = ? AND channel = 'dm'`).run(status, outcome, next_try, retry_at, due, one.did, one.letter);
      }
      return until;
    });
  // This person can be reached, so their other refusals weren't about them.
  // We may only find out later that it went out. Anyone refused since then still
  // counts, because our account may have been blocked after it.
  const dmWentOut = ({ did, turn }) =>
    q(`UPDATE deliveries SET refused = 0, excused = CASE WHEN did = ? THEN 0 WHEN excused = 1 THEN 2 ELSE excused END
       WHERE channel = 'dm' AND (refused > 0 OR excused > 0) AND refused_turn < ?`).run(did, turn);
  const isWaiting = (channel) => !!q("SELECT 1 FROM waits WHERE channel = ? AND until > ?").get(channel, now());
  const paused = () => JSON.stringify([...CHANNELS, "pretend"].filter((channel) => !switches.mark(channel)));
  const keyOf = (row) => `${row.did}/${row.letter}/${row.channel}`;

  // Attempts the ledger hasn't heard the result of, then ones with no clear
  // answer, or cut short by a crash.
  async function settle() {
    for (const row of q(`SELECT * FROM deliveries WHERE status = 'reporting'
      AND next_try <= ? ORDER BY next_try LIMIT ?`).all(now(), SENDS)) await tell(row);
    for (const row of q(`SELECT * FROM deliveries WHERE status IN ('sending', 'stopping')
      AND next_try <= ? ORDER BY next_try LIMIT ?`).all(now(), CHECKS)) {
      let found = false;
      try {
        found = await senders[row.channel]?.find(keyOf(row));
      } catch {}
      const wait = CHECK_AGAIN[row.checks];
      if (found === true) {
        if (row.channel === "dm") dmWentOut(row);
        await report(row, "sent");
      } else if (wait === undefined) await report(row, "unsure", "NoAnswer");
      else
        q(`UPDATE deliveries SET checks = checks + 1, next_try = ?
           WHERE did = ? AND letter = ? AND channel = ? AND attempt IS ?
             AND status IN ('sending', 'stopping')`).run(
          row.next_try + wait, row.did, row.letter, row.channel, row.attempt);
      note(`${row.channel}: looked for one with no clear answer`);
    }
  }

  // A letter that moved to a new day can still have an attempt from the old one.
  // It waits until we know how that went: finish() then frees it or ends it.
  const UNRESOLVED = `EXISTS (SELECT 1 FROM deliveries d WHERE d.did = reminders.did
    AND d.letter = reminders.letter AND d.status IN ('sending', 'stopping', 'reporting'))`;
  const LEAVING = "did IN (SELECT did FROM leaving)";
  async function sendDue() {
    await choices.ready();
    // Everything due becomes one row per letter and channel. The primary key
    // means a second row can't exist, however often this runs.
    together(() => {
      dropUnconfirmed();
      tidyConfirmations(db, now());
      limits.tidy();
      q("UPDATE deliveries SET due = NULL WHERE status = 'off' AND due IS NOT NULL").run();
      q("UPDATE deliveries SET next_try = 0 WHERE status = 'failed' AND next_try BETWEEN 1 AND ?").run(now() - COME_BACK);
      for (const r of q(`SELECT * FROM reminders WHERE done = 0 AND send_at <= ? AND NOT ${UNRESOLVED} AND NOT ${LEAVING}`).all(now() + RECHECK)) {
        // send_at only narrows the search. Time zone rules may have changed
        // since it was saved, so work the moment out again.
        // Test letters have an exact time instead of a date.
        const at = r.test ? r.send_at : nudgeAt({ opensOn: r.opens_on, timeZone: r.time_zone });
        if (at !== r.send_at)
          q("UPDATE reminders SET send_at = ? WHERE did = ? AND letter = ?").run(at, r.did, r.letter);
        if (at > now()) continue;
        const channels = pretend && r.test ? ["pretend"]
          : CHANNELS.filter((channel) => senders[channel] && addressOf({ did: r.did, channel }));
        for (const channel of channels)
          q(`INSERT OR IGNORE INTO deliveries (did, letter, channel, status, next_try, test, due)
             VALUES (?, ?, ?, 'pending', 0, ?, ?)`).run(r.did, r.letter, channel, r.test, at);
        q(`UPDATE reminders SET ${DONE} WHERE did = ? AND letter = ?`).run(r.did, r.letter);
      }
    });
    await switches.settle();
    for (let tried = 0; tried < SENDS;) {
      // The one that could have gone first, so neither new ones nor ones being
      // tried again can keep the others waiting for good.
      //
      // One at a time, because each can change what's next: the service can't
      // send, say, someone may have paused it, or a person has had their most.
      const waiting = q(`SELECT * FROM deliveries WHERE status = 'pending'
        AND next_try <= ? AND NOT ${LEAVING} AND channel NOT IN (SELECT channel FROM waits WHERE until > ?)
        AND channel NOT IN (SELECT value FROM json_each(?))
        ORDER BY max(next_try, coalesce(due, 0)) LIMIT 1`).get(now(), now(), paused());
      if (!waiting) break;
      // None of these use up a try, or a place in this run.
      const personFree = limits.personFree(waiting.did);
      if (personFree > now()) {
        // All of theirs at once, rather than finding out again for each. They
        // aren't late until there's room again, so they're due from then.
        q("UPDATE deliveries SET next_try = max(next_try, ?), due = max(due, ?) WHERE did = ? AND status = 'pending'")
          .run(personFree, personFree, waiting.did);
        continue;
      }
      const channelFree = limits.channelFree(waiting.channel);
      if (channelFree > now()) {
        hold(waiting.channel, { refused: true, wait: channelFree - now(), code: "OurDailyLimit" });
        continue;
      }
      tried++;
      const row = q(`UPDATE deliveries SET status = 'sending', tries = tries + 1,
          attempt = ?, checks = 0, next_try = ?, turn = 1 + (SELECT max(turn) FROM deliveries)
        WHERE did = ? AND letter = ? AND channel = ? AND status = 'pending' RETURNING *`)
        .get(randomBytes(16).toString("hex"), now(), waiting.did, waiting.letter, waiting.channel);
      if (!row) continue;
      const to = senders[row.channel] && addressOf(row);
      if (!to) {
        finish(row, "off");
        continue;
      }
      // It waits, so a mistake in the list can't lose a reminder.
      if (!reaches(row.channel, to, row.did)) {
        uncount(row);
        finish(row, "pending", "NotOnTheList", now() + PAUSED);
        continue;
      }
      if (row.channel !== "pretend") limits.count(row);
      const { asked, askLedger, stillAllowed } = permission(row, to);
      let sent = false;
      let problem;
      let design;
      try {
        design = row.channel === "email" && emails.letterReady({
          openUrl: `${appUrl}/#/letter/${row.letter}`,
          unsubscribeUrl: `${appUrl}${UNSUBSCRIBE}?t=${unsubscribeToken(row.did)}`,
          test: !!row.test,
        });
      } catch {
        problem = { refused: true, code: "NotReady" }; // Nothing was handed over.
      }
      if (!problem) try {
        await senders[row.channel].send({
          key: keyOf(row),
          to,
          did: row.did,
          askLedger,
          // The last thing before it's handed over.
          stillAllowed: () => stillAllowed() && (limits.handingOver(row), true),
          ...(design && { email: design }),
          text: `${row.test ? "[Test] " : ""}Told you we'd talk soon. A letter from your past self is ready to open: ${appUrl}/#/letter/${row.letter}`,
        });
        sent = true;
      } catch (error) {
        problem = error || {};
      }
      // If saving the result fails, the row stays on "sending" and settle()
      // looks for the message.
      if (sent) {
        if (row.channel === "dm") dmWentOut(row);
        await report(row, "sent");
        note(`${row.channel}: sent one`);
        continue;
      }
      // A sender says so if it was clearly refused (for now, or for good), or if
      // it stopped before handing anything over. After any other error it may
      // have gone out, so leave it for settle() to check.
      if (!problem.refused && !problem.final && !problem.stopped) continue;
      limits.undo(row);
      if (problem.stopped) {
        await notAllowed(row, asked.answer);
        continue;
      }
      const wait = RETRY_AFTER[row.tries - 1];
      const reason = problem.code ?? "Failed";
      // Refused before the ledger was asked, so there's nothing to tell it.
      const end = asked.answer === null ? finish : report;
      if (!problem.final && hold(row.channel, problem)) {
        // Still due, so it goes as soon as the channel's wait is over.
        uncount(row);
        await end(row, "pending", reason, now());
        continue;
      }
      const again = row.channel === "dm" && problem.maybeUs && !problem.final ? refusedDm(row) : null;
      if (again !== null) {
        await end(row, "pending", reason, again);
        continue;
      }
      // Now it's clear that it's about them.
      if (problem.final) q("UPDATE deliveries SET refused = 0 WHERE did = ? AND letter = ? AND channel = ?").run(row.did, row.letter, row.channel);
      if (problem.final || wait === undefined) await end(row, "failed", reason);
      else await end(row, "pending", reason, now() + wait);
      note(`${row.channel}: couldn't send one (${reason})`);
    }
    await settle();
  }

  // Everything older than a deletion. Anything newer stays. Then whatever was off
  // stays off too, because that's what they saw. The ledger has forgotten those, so
  // they count as unfinished, and the daily job saves them there again.
  const OFF = "kind IN ('delivery', 'dm', 'reminder') AND value = 'off'";
  const deleteOlder = (did, version) => {
    const old = [did, ...version];
    const kept = (kind) => !!choices.get(did, undefined, kind);
    q(`DELETE FROM choices WHERE did = ? AND (restore, count) < (?, ?) AND NOT (${OFF})`).run(...old);
    choices.mark(deletedAs(did), "", version);
    q("DELETE FROM agents WHERE did = ? AND (made_restore, made_count) < (?, ?)").run(...old);
    const hasNewer = q(`SELECT 1 FROM choices WHERE did = ? AND (restore, count) > (?, ?) AND kind <> 'reread' AND NOT (kind = 'address' AND value = 'changed')
      UNION SELECT 1 FROM reminders WHERE did = ? AND (made_restore, made_count) > (?, ?)
      UNION SELECT 1 FROM people WHERE did = ? AND email IS NOT NULL AND did IN (SELECT did FROM choices WHERE kind = 'address')
      UNION SELECT 1 FROM agents WHERE did = ?`).get(...old, ...old, did, did);
    if (hasNewer) q(`UPDATE choices SET noted = 0 WHERE did = ? AND (restore, count) < (?, ?) AND ${OFF}`).run(...old);
    else q("DELETE FROM choices WHERE did = ? AND (restore, count) < (?, ?)").run(...old);
    q(`DELETE FROM reminders WHERE did = ? AND (made_restore, made_count) < (?, ?) AND letter NOT IN
       (SELECT item FROM choices WHERE did = ? AND ${OFF})`).run(...old, did);
    q(`DELETE FROM deliveries WHERE did = ? AND NOT EXISTS
       (SELECT 1 FROM reminders r WHERE r.did = deliveries.did AND r.letter = deliveries.letter)`).run(did);
    if (!["delivery", "dm", "address"].some(kept)) return q("DELETE FROM people WHERE did = ?").run(did);
    if (!q("SELECT 1 FROM people WHERE did = ?").get(did)) return; // Only a refused address.
    if (!kept("delivery")) q("UPDATE people SET delivery = 1 WHERE did = ?").run(did);
    for (const kind of ["dm", "address"]) if (!kept(kind)) makes[kind]({ did, value: "off" })();
  };
  // Whether anything here is on, or was added. What's off doesn't count.
  const hasTurnedOn = (did) =>
    !!q(`SELECT 1 FROM people WHERE did = ? AND email IS NOT NULL
      UNION SELECT 1 FROM choices WHERE did = ? AND value = 'on'
      UNION SELECT 1 FROM reminders WHERE did = ? AND NOT EXISTS (SELECT 1 FROM choices c
        WHERE c.did = reminders.did AND c.item = reminders.letter AND c.kind = 'reminder' AND c.value IN ('off', 'deleted'))
      UNION SELECT 1 FROM agents WHERE did = ?`).get(did, did, did, did);
  const hasAnything = (did) =>
    !!q(`SELECT 1 FROM people WHERE did = ? UNION SELECT 1 FROM choices WHERE did = ? AND kind <> 'reread'
      UNION SELECT 1 FROM reminders WHERE did = ? UNION SELECT 1 FROM agents WHERE did = ?`).get(did, did, did, did);
  // An address we refused can leave its choice behind, and an empty row in people.
  // Neither counts.
  const hasSomething = (did) =>
    !!q(`SELECT 1 FROM people WHERE did = ? AND (email IS NOT NULL OR did IN (SELECT did FROM choices WHERE kind IN ('delivery', 'dm')))
      UNION SELECT 1 FROM reminders WHERE did = ? UNION SELECT 1 FROM agents WHERE did = ?`).get(did, did, did);
  // How each kind of change is made here, whether a person asked for it or the
  // daily job is settling one. Each gives a function that takes the version.
  const makes = {
    delivery: ({ did, value }) => () => {
      q(`INSERT INTO people (did, delivery) VALUES (?, ?)
         ON CONFLICT (did) DO UPDATE SET delivery = excluded.delivery`).run(did, value === "on" ? 1 : 0);
      tidy(did);
    },
    dm: ({ did, value }) => () => {
      q(`INSERT INTO people (did, dm) VALUES (?, ?)
         ON CONFLICT (did) DO UPDATE SET dm = excluded.dm`).run(did, value === "on" ? 1 : 0);
      tidy(did);
    },
    // The ledger never has the address, so the daily job can only remove it.
    address: ({ did }) => () => {
      q(`UPDATE people SET email = NULL, confirmed = 0, token = NULL,
         token_ends = NULL, unsubscribe = NULL, email_since = NULL WHERE did = ?`).run(did);
      tidy(did);
    },
    reminder: ({ did, item, value }) => () => {
      if (value === "deleted") return takeAway(did, item);
      q(`UPDATE reminders SET ${DONE} WHERE did = ? AND letter = ? AND done = 0 AND test = 0`).run(did, item);
      // It may have come due already, and be waiting to go out.
      q("UPDATE deliveries SET status = 'off' WHERE did = ? AND letter = ? AND status = 'pending'").run(did, item);
      stopLetter(did, item);
    },
    // False if there's no room for it to wait again.
    date: ({ did, item, value }) => (version) => {
      const row = q("SELECT done FROM reminders WHERE did = ? AND letter = ? AND test = 0").get(did, item);
      if (!row) return;
      // The old day may have come before this was saved. If the reminder hasn't
      // gone out, it waits for the new day. One that was turned off stays off.
      if (row.done) {
        const left = q("SELECT 1 FROM deliveries WHERE did = ? AND letter = ? AND status <> 'off'").get(did, item);
        const off = ["off", "deleted"].includes(choices.get(did, item, "reminder")?.value);
        if (!left || off) return;
        if (!wentOut(did, item) && !fits(did, item, value)) return false;
        if (!endOldDay(did, item)) return;
      }
      save(did, item, value, version);
    },
    agent: ({ did, item }) => () => q("DELETE FROM agents WHERE did = ? AND id = ?").run(did, item),
    // One the daily job found in the ledger, that nobody here is waiting for. For
    // what someone asks for, see finishDeletion.
    account: ({ did }) => (version) => {
      stopped(did, "deleted");
      // The daily job can find a deletion again that was already done. They may have
      // signed in since, and that stays.
      const isDone = versionsIn(notedDeletions(did)).some((done) => compareVersions(done, version) >= 0);
      deleteOlder(did, version);
      if (isDone) return;
      if (!hasSomething(did)) return deleted(did);
      // What's here is newer. It may be an address we're about to refuse: see setEmail.
      for (const request of waiting) if (request.did === did) request.mayLeave = true;
    },
  };
  const settleChange = (thing) => makes[thing.kind](thing);
  const change = async (thing, apply = settleChange(thing)) => {
    checkLeaving(thing.did);
    // From before a deletion that's done. Nothing like that is saved again.
    if (versionsIn(notedDeletions(thing.did)).some((done) => compareVersions(done, thing.version) > 0)) return false;
    return choices.change({ ...thing, apply });
  };
  // Tries to finish a deletion, and says if it's done. The ledger comes first, and
  // it's always asked for the same version, so a try we never heard about can't
  // matter. Two callers share one try, but only of the same deletion: one that's done
  // here can still be waiting to tell the ledger so, when they've come back and ask
  // for another.
  const finishing = new Map();
  const isFinishing = (did) => {
    const row = leavingAs(did);
    const one = row && finishing.get(did);
    return !!one && one.restore === row.restore && one.count === row.count;
  };
  const finishDeletion = (did) => {
    const row = leavingAs(did);
    if (!row) return true;
    if (!isFinishing(did)) {
      const one = { ...row };
      finishing.set(did, one);
      one.done = tryDeletion(did).finally(() => { if (finishing.get(did) === one) finishing.delete(did); });
    }
    return finishing.get(did).done;
  };
  const tryDeletion = async (did) => {
    try {
      await choices.ready();
      for (let row; (row = leavingAs(did)); ) {
        // After a restore the ledger refuses this one, and a newer one could cover
        // something they didn't mean. That's for whoever finishes the restore.
        if (row.restore !== q("SELECT restore FROM office").get().restore) return false;
        const version = [row.restore, row.count];
        const isSame = () => {
          const now = leavingAs(did);
          return !!now && compareVersions([now.restore, now.count], version) === 0;
        };
        const apply = () => {
          // Only the one we're waiting for. A late answer changes nothing.
          if (!isSame()) return;
          countDeletion(did);
          stopped(did, "deleted");
          deleteOlder(did, version);
          if (!hasTurnedOn(did) && hasAnything(did)) {
            // Only possible if the site went back to a version that doesn't know about
            // this table: something newer was turned off. They still want to be
            // deleted, so a new deletion covers that too. Nothing can be turned on
            // before it's done, because the row stays.
            const [restore, count] = choices.next();
            q("UPDATE leaving SET restore = ?, count = ? WHERE did = ?").run(restore, count, did);
            Object.assign(finishing.get(did) ?? {}, { restore, count }); // Still this try.
            return;
          }
          q("DELETE FROM leaving WHERE did = ?").run(did);
          // The same, but they turned something on. They've come back.
          if (!hasTurnedOn(did)) deleted(did);
        };
        // The ledger refuses it if it has a newer deletion, which covers this one.
        if (!(await choices.change({ did, kind: "account", value: "deleted", version, apply }))) {
          const entry = await choices.ask("look", { did, kind: "account" });
          if (entry && compareVersions(entry.version, version) > 0) together(apply);
        }
        if (isSame()) return false;
      }
      return true;
    } catch {
      return false;
    }
  };
  // Everything here that the ledger could know about.
  // Cloudflare's database can join five lists at most.
  const things = () => [
    ...q("SELECT did FROM people UNION SELECT did FROM reminders UNION SELECT did FROM choices WHERE kind <> 'reread' UNION SELECT did FROM agents UNION SELECT did FROM leaving").all()
      .flatMap(({ did }) => ["account", "delivery", "dm", "address"].map((kind) => ({ did, kind }))),
    ...q("SELECT did, letter AS item FROM reminders WHERE test = 0 UNION SELECT did, item FROM choices WHERE kind IN ('reminder', 'date')").all()
      .flatMap(({ did, item }) => ["reminder", "date"].map((kind) => ({ did, item, kind }))),
    ...q("SELECT did, id AS item FROM agents").all().map(({ did, item }) => ({ did, item, kind: "agent" })),
  ];
  const missing = () => [
    ...q("SELECT did FROM people WHERE dm = 1").all().map(({ did }) => ({ did, kind: "dm", value: "off" })),
    ...q("SELECT did FROM people WHERE email IS NOT NULL").all().map(({ did }) => ({ did, kind: "address", value: "removed" })),
    ...q("SELECT did FROM people WHERE delivery = 0").all().map(({ did }) => ({ did, kind: "delivery", value: "off" })),
  ].filter(({ did, kind }) => !choices.get(did, undefined, kind));
  // `add` is for a letter with no reminder here. Without it, a reminder that was
  // taken away meanwhile stays away.
  const changeDate = async (did, letter, when, version, add = false) => {
    let refused = false;
    const thing = { did, item: letter, kind: "date", value: when, version };
    // Its day may come, and its reminder fail, while the ledger is saving this.
    // If we never hear back, it keeps its place until the daily job settles it.
    q("UPDATE reminders SET moving = ? WHERE did = ? AND letter = ? AND done = 0 AND test = 0").run(version[1], did, letter);
    // With no reminder here to say so, this does.
    if (add) choices.mark(did, letter, version);
    await change(thing, (at) => {
      if (q("SELECT 1 FROM reminders WHERE did = ? AND letter = ?").get(did, letter)) refused = makes.date(thing)(at) === false;
      else if (add && wanted(did)) {
        // Others may have been added while the ledger was saving this.
        refused = !fits(did, letter, when);
        if (!refused) save(did, letter, when, version);
      }
    });
    q("UPDATE reminders SET moving = NULL WHERE did = ? AND letter = ? AND moving = ?").run(did, letter, version[1]);
    if (refused) throw full();
  };
  const putBack = createPutBack({
    q, together, now, choices,
    inside: { makes, save, deleteOlder, notedDeletions, leavingAs, addressOf, wanted, wentOut, endOldDay, fits, countDeletion, deletionsOf, done: DONE,
      markDeleted: (did, version) => choices.mark(deletedAs(did), "", version) },
  });
  // Straight away, before the ledger knows: whatever is on its way out isn't
  // tried again, even if the same thing is turned back on a moment later.
  const stopSending = (did, channels) => {
    for (const channel of channels) {
      neverAgain("did = ? AND channel = ?", did, channel);
      q("UPDATE deliveries SET status = 'stopping' WHERE did = ? AND channel = ? AND status = 'sending'").run(did, channel);
    }
  };
  // An admin paused this, or null. The page says what people can do meanwhile.
  const whenPaused = (channel) => switches.mark(channel) !== null ? null
    : new ReminderError(503, switches.mark("email") === null ? "Reminders are paused right now." : "Bluesky DMs are paused right now.", "Paused");
  const cantEmail = () => whenPaused("email") ?? new ReminderError(503, "We can't send emails right now. Try again later.");
  // For an email that isn't a reminder, so the ledger has nothing to claim. But
  // sending has to be on. `allowed` is checked right before it goes.
  // `counted` is its row in the limits.
  const sendNow = async ({ allowed, counted, ...message }) => {
    const mark = switches.mark("email");
    if (isWaiting("email") || !mark || !reaches("email", message.to, message.did)) throw cantEmail();
    let sending = false;
    try {
      await email.send({
        ...message,
        async askLedger() {
          sending = (await switches.check()).sending.on === true;
          if (!sending) throw cantEmail();
        },
        stillAllowed: () => sending && switches.mark("email") === mark && !isWaiting("email") && reaches("email", message.to, message.did) && !isLeaving(message.did) && allowed() &&
          (countedNow(db, counted, now()), true),
      });
    } catch (problem) {
      // Something else may have found out first, while this one was waiting.
      throw hold("email", problem) || (problem?.stopped && (isWaiting("email") || switches.mark("email") !== mark)) ? cantEmail() : problem;
    }
  };
  const changedMeanwhile = () => new ReminderError(409, "Your settings changed while we were checking. Try again.");

  let running;
  return {
    ready: choices.ready,
    canSend,
    pretends: !!pretend, // Test letters are only pretend here.
    settings,
    // Why each way is paused for everyone, or null. The page shows it before they
    // choose.
    paused: () => Object.fromEntries(CHANNELS.map((channel) => [channel, whenPaused(channel)?.message ?? null])),
    reachable,
    during,

    // Stops or restarts every DM and email, keeping the person's choices.
    async setDelivery(did, on) {
      if (typeof on !== "boolean") throw new ReminderError(400, "Choose on or off.");
      if (!on) {
        stopped(did, "delivery");
        stopSending(did, CHANNELS);
      }
      await change({ did, kind: "delivery", value: on ? "on" : "off", version: await versionFor(did) });
      return settings(did);
    },

    // Everything held about one person. Totals stay: they don't say who.
    async forget(did) {
      stopped(did, "account");
      deleting.set(did, (deleting.get(did) ?? 0) + 1);
      try {
        // Before this nothing has changed, so if it fails they're told that.
        await choices.ready();
        const old = leavingAs(did);
        const current = q("SELECT restore FROM office").get().restore;
        if (!isFinishing(did) && (!old || old.restore === current))
          together(() => {
            // Nothing waits between the version and saving it. From here on they're
            // leaving, even if we stop now.
            const [restore, count] = choices.next();
            q(`INSERT INTO leaving (did, restore, count, saved) VALUES (?, ?, ?, ?) ON CONFLICT (did) DO UPDATE
              SET restore = excluded.restore, count = excluded.count`).run(did, restore, count, now());
            countDeletion(did);
            stopSending(did, CHANNELS);
            q("DELETE FROM deliveries WHERE did = ? AND status = 'pending'").run(did);
            leaves(did);
          });
        if (!(await finishDeletion(did))) throw stillLeaving();
      } finally {
        const others = deleting.get(did) - 1;
        if (others) deleting.set(did, others);
        else deleting.delete(did);
      }
    },
    // Before anything else someone asks for. True if they were leaving and that's
    // done now. Throws if it can't be done yet. A change doesn't wait for someone who
    // is asking to be deleted right now: that refuses it. Signing in does.
    async finishLeaving(did, wait = false) {
      // Before they see their settings. `wait` is for signing in.
      if (wait && putBack.wasRestored()) await putBack.comeBack(did);
      if (!isLeaving(did) || (!wait && deleting.has(did))) return false;
      if (!(await finishDeletion(did))) throw stillLeaving();
      return true;
    },
    // How many deletions aren't finished. Only a number, for Admin.
    leaving: () => q("SELECT count(*) AS n FROM leaving").get().n,

    // They've signed in, so an older deletion doesn't end that.
    signedIn(did) {
      for (const request of waiting) if (request.did === did) request.mayLeave = false;
    },

    // Returns the token once. After that nobody can see it again.
    async addAgent(did, name) {
      const label = typeof name === "string" ? name.replace(/\p{C}/gu, "").trim() : "";
      if (!label || label.length > 60) throw new ReminderError(400, "Give the agent a name, up to 60 characters.");
      const version = await versionFor(did);
      if (q("SELECT count(*) AS n FROM agents WHERE did = ?").get(did).n >= 20)
        throw new ReminderError(409, "You have 20 agents connected. Disconnect one first.");
      const token = randomBytes(32).toString("base64url");
      q("INSERT INTO agents (id, did, name, token, added, made_restore, made_count) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(randomBytes(16).toString("hex"), did, label, hash(token), now(), ...version);
      return { token };
    },
    agents: (did) => q("SELECT id, name, added FROM agents WHERE did = ? ORDER BY added DESC").all(did).map((a) => ({ ...a })),
    async removeAgent(did, id) {
      if (!q("SELECT 1 FROM agents WHERE did = ? AND id = ?").get(did, typeof id === "string" ? id : "")) return;
      await change({ did, item: id, kind: "agent", value: "disconnected", version: await versionFor(did) });
    },
    // Whose agent this is, or undefined.
    agentOwner: (token) => q("SELECT did FROM agents WHERE token = ?").get(hash(token))?.did,

    // `where` is set by our own code, never by the caller.
    countSealed(where) {
      if (!["browser", "agent"].includes(where)) throw new Error("Unknown place");
      count(`sealed_${where}`);
    },

    countImported: () => count("imported"),

    totals() {
      const weeks = {};
      const all = { sealed_browser: 0, sealed_agent: 0, imported: 0, sent_dm: 0, sent_email: 0, failed: 0, unsure: 0 };
      for (const { week, name, count } of q("SELECT * FROM totals ORDER BY week DESC").all()) {
        all[name] += count;
        (weeks[week] ??= {})[name] = count;
      }
      return {
        ...all,
        people: q("SELECT count(*) AS n FROM people").get().n,
        waiting: q("SELECT count(*) AS n FROM reminders WHERE done = 0 AND test = 0").get().n,
        weeks: Object.entries(weeks).slice(0, 12).map(([week, counts]) => ({ week, ...counts })),
      };
    },

    // A test letter goes down the same path as any other, but at an exact time.
    // It isn't anyone's choice, so the ledger only hears about it being sent.
    async addTest(did, letter, timeZone) {
      checkLetter(letter);
      if (!isTimeZone(timeZone)) throw new ReminderError(400, "That time zone isn't valid.");
      if (!pretend && !reachable(did))
        throw new ReminderError(409, "Turn on delivery and a DM or confirmed email first, or there's nothing to test.");
      const version = await versionFor(did);
      const at = now() + TEST_DELAY;
      q(`INSERT INTO reminders (did, letter, opens_on, time_zone, send_at, test, made_restore, made_count)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`).run(did, letter, localDate(at, timeZone), timeZone, at, ...version);
    },
    // Only ever a test letter of their own. For anything else, it changes
    // nothing and gives false.
    removeTest: (did, letter) =>
      together(() => {
        if (typeof letter !== "string" || !q("SELECT 1 FROM reminders WHERE did = ? AND letter = ? AND test = 1").get(did, letter)) return false;
        stopped(did, letter);
        takeAway(did, letter);
        return true;
      }),
    tests: (did) =>
      q("SELECT letter, send_at, done FROM reminders WHERE did = ? AND test = 1 ORDER BY send_at DESC")
        .all(did)
        .map((r) => ({
          letter: r.letter,
          sendAt: r.send_at,
          done: !!r.done,
          deliveries: q("SELECT channel, status, reason FROM deliveries WHERE did = ? AND letter = ? ORDER BY channel")
            .all(did, r.letter),
        })),

    // The person has read it on or after its day, so a waiting nudge can go.
    // Test letters keep theirs: the delivery is what's being tested.
    read: (did, letter) =>
      together(() => {
        checkLetter(letter);
        if (q("SELECT 1 FROM reminders WHERE did = ? AND letter = ? AND test = 1").get(did, letter)) return;
        takeAway(did, letter);
      }),

    async setDm(did, on) {
      if (typeof on !== "boolean") throw new ReminderError(400, "Choose on or off.");
      if (on && !dm) throw new ReminderError(409, "Talk Soon can't send Bluesky DMs yet.");
      if (!on) {
        stopped(did, "dm");
        stopSending(did, ["dm"]);
      }
      return during(did, async (request) => {
        const version = await versionFor(did);
        if (on && whenPaused("dm")) throw whenPaused("dm");
        let canSend = true;
        if (on)
          try {
            // Not while DMs are waiting, or asking again and again could keep
            // them waiting.
            if (isWaiting("dm")) throw null;
            canSend = await dm.canSend(did);
          } catch (problem) {
            // One person's check only stops everyone's DMs if we're asked to slow
            // down. Other problems may be about them. The next DM finds out.
            if (problem?.code === "SlowDown") hold("dm", problem);
            throw whenPaused("dm") ?? new ReminderError(503, "We can't check your Bluesky chat settings right now. Try again later.");
          }
        if (!canSend)
          throw new ReminderError(
            409,
            "Your Bluesky chat settings don't let our account message you. Follow @talksoon.at or allow messages from everyone, then try again.",
          );
        // Checking takes a moment. A newer "off" or a deletion wins.
        if (on && request.undone("delivery", "dm"))
          throw changedMeanwhile();
        await change({ did, kind: "dm", value: on ? "on" : "off", version });
        return settings(did);
      });
    },

    async setEmail(did, address) {
      if (!email) throw new ReminderError(409, "Talk Soon can't send emails yet.");
      const value = typeof address === "string" ? address.trim() : "";
      if (value.length > 254 || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(value))
        throw new ReminderError(400, "That doesn't look like an email address.");
      if (!reaches("email", value, did)) throw new ReminderError(409, "Talk Soon isn't open to everyone right now, so it can't email that address.");
      const p = person(did);
      if (p && !p.delivery) throw new ReminderError(409, "Turn delivery back on first.");
      if (p?.confirmed && p.email === value) return settings(did);
      // Before anything changes, so they keep the address they have.
      if (isWaiting("email")) throw cantEmail();
      return during(did, async (request) => {
        const token = randomBytes(32).toString("base64url");
        const confirmUrl = `${appUrl}/#/confirm/${token}`;
        // Before anything changes, in case there's a problem with them.
        let designs;
        try {
          designs = {
            changed: emails.addressChanged({ settingsUrl: `${appUrl}/#/settings/reminders` }),
            confirm: emails.confirmEmail({ confirmUrl }),
          };
        } catch {
          throw cantEmail();
        }
        let before = null; // The confirmed address this replaces.
        // Everything here waits for something. Turning delivery off or deleting the
        // account meanwhile ends it, even if they've turned it on or come back since.
        const stoppedBy = (...what) => request.undone("delivery", ...what);
        const ended = (...what) => person(did)?.delivery !== 1 || stoppedBy(...what);
        const version = await versionFor(did);
        if (stoppedBy("email")) throw changedMeanwhile();
        if (!switches.mark("email")) throw cantEmail();
        // Before the ledger hears about it, or a refusal would lose the old one.
        const old = person(did);
        const replaces = !!old?.confirmed && !!old.email && old.email !== value;
        const counted = together(() => countConfirmation(db, { did, email: value, now: now(), hash: keyed, emailsPerDay, replaces, dms: !!dm }));
        // Only now, because a change that's refused mustn't stop a reminder.
        stopSending(did, ["email"]);
        let kept = false;
        const saved = await change({ did, kind: "address", value: "changed", version }, () => {
          const old = person(did);
          // Ended while the ledger was saving it, so keep the address they had.
          // Its version is still saved, so this and the ledger agree.
          kept = old?.delivery === 0 || stoppedBy();
          if (kept) return;
          before = old?.confirmed ? old.email : null;
          // Confirmed while the ledger was saving this.
          if (!replaces && before !== null && before !== value) counted.note = countNote(db, now());
          q(`INSERT INTO people (did, email, token, token_ends, email_since) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (did) DO UPDATE SET email = excluded.email, confirmed = 0,
               token = excluded.token, token_ends = excluded.token_ends,
               email_since = excluded.email_since, unsubscribe = NULL`).run(
            did, value, hash(token), now() + CONFIRM_FOR, now());
          tidy(did);
        });
        if (!saved || kept) throw changedMeanwhile();
        // First, and whether or not the new address works: someone else may have
        // done this. We don't keep the old address, so there's only one try.
        if (before !== null && before !== value)
          try {
            await sendNow({
              key: `changed/${hash(token)}`,
              to: before,
              did,
              counted: counted.note,
              allowed: () => !ended(),
              email: designs.changed,
              text: "Your Talk Soon email address was changed. We won't send letter reminders to this address anymore.",
            });
          } catch (error) {
            note(`email: couldn't tell an old address (${error?.code ?? "no clear answer"})`);
          }
        try {
          await sendNow({
            key: `confirm/${hash(token)}`,
            to: value,
            did,
            counted: counted.confirmation,
            allowed: () => !ended("email") && person(did).token === hash(token), // Only the newest link.
            email: designs.confirm,
            text: `Confirm this address for Talk Soon reminders: ${confirmUrl}`,
          });
        } catch (error) {
          if (error?.status) throw error;
          note(`email: couldn't send a confirmation (${error?.code ?? (error?.stopped ? "stopped" : "no clear answer")})`);
          if (error?.stopped) {
            // A deletion that was settled just now keeps what's newer than it. We're
            // about to refuse this address, so it can't stay.
            if (request.undone() && person(did)?.token === hash(token))
              together(() => {
                makes.address({ did })();
                q("DELETE FROM people WHERE did = ? AND dm = 0 AND delivery = 1").run(did); // Nothing else was chosen.
                // Only the address kept them here, unless they've signed in again.
                if (request.mayLeave && !hasSomething(did)) deleted(did);
              });
            throw changedMeanwhile();
          }
          if (error?.final) throw new ReminderError(409, "We couldn't send an email to that address. Check it for typos, or try a different one.");
          if (error?.refused) throw cantEmail();
          throw new ReminderError(503, "We're not sure your confirmation email was sent. Check your inbox, and try again if it isn't there in a few minutes.");
        }
        return settings(did);
      });
    },

    confirmEmail(token) {
      if (!email) throw new ReminderError(409, "Talk Soon can't send emails yet.");
      const owner = typeof token === "string" && q("SELECT did FROM people WHERE token = ?").get(hash(token));
      if (owner && isLeaving(owner.did)) throw stillLeaving();
      const done = typeof token === "string" && together(() => {
        const one = q(`UPDATE people SET confirmed = 1, token = NULL, token_ends = NULL
          WHERE token = ? AND token_ends > ? RETURNING did`).get(hash(token), now());
        if (one) unsubscribeToken(one.did);
        return !!one;
      });
      if (!done)
        throw new ReminderError(400, "This link has expired or was already used.");
    },

    async removeEmail(did) {
      stopped(did, "email");
      stopSending(did, ["email"]);
      await change({ did, kind: "address", value: "removed", version: await versionFor(did) });
      return settings(did);
    },

    // From the link in an email. True once the address is gone from here and the
    // ledger has agreed. False if the link isn't in use. Otherwise it throws.
    async unsubscribe(token) {
      // First, even for a link we don't know: after a restore, we might have
      // forgotten it.
      await choices.ready();
      const owner = () =>
        typeof token === "string" && /^[\w-]{43}$/.test(token) && q("SELECT did FROM people WHERE unsubscribe = ?").get(token)?.did;
      const did = owner();
      if (!did) return false;
      // The address goes with the account.
      if (isLeaving(did) && !(await finishDeletion(did))) throw stillLeaving();
      if (!owner()) return true;
      const version = await versionFor(did);
      // Gone already. If there's a newer address, it isn't this link's to remove.
      if (!owner()) return true;
      stopped(did, "email");
      stopSending(did, ["email"]);
      await change({ did, kind: "address", value: "removed", version });
      if (owner()) throw new ReminderError(503, "That didn't work just now. Try again in a minute.");
      return true;
    },

    // One event from Cloudflare about an email that was sent. Safe to get twice,
    // late or out of order. If it throws, it needs to be given again later.
    async emailEvent(event) {
      // Better that it's given to us again than ignored for good.
      if (!sendingDomain) throw new Error("The sending domain isn't set");
      // If we had our own domain wrong, every event would be ignored. This shows it.
      if (event?.source?.domain !== sendingDomain) note("email: ignored an event that isn't from our sending domain");
      const gone = goneForGood(event, sendingDomain);
      if (!gone) return;
      await choices.ready();
      // Not if it was added again since: that event is about the time before. At
      // the same moment we can't tell, so it stays.
      const SAME = "lower(email) = lower(?) AND coalesce(email_since, 0) < ?";
      const still = (did) => !!q(`SELECT 1 FROM people WHERE did = ? AND ${SAME}`).get(did, gone.address, gone.at);
      let problem;
      for (const { did } of q(`SELECT did FROM people WHERE ${SAME}`).all(gone.address, gone.at))
        try {
          if (isLeaving(did)) continue; // It goes with the account.
          const version = await versionFor(did);
          if (!still(did)) continue;
          // They may be changing it right now. Ours would be the newer change, and
          // would remove the new address too.
          if ([...waiting].some((request) => request.did === did)) throw new ReminderError(503, "Busy. Try again later.");
          stopSending(did, ["email"]);
          await change({ did, kind: "address", value: "removed", version });
          if (still(did)) throw new ReminderError(503, "Not removed yet. Try again later.");
          note("email: removed an address that can't be emailed");
        } catch (error) {
          problem = error; // The others can still go.
        }
      if (problem) throw problem;
    },

    // How many more letters this person can have a reminder waiting for.
    room,

    list: (did) => {
      const deliveries = new Map();
      for (const { letter, ...delivery } of q("SELECT letter, channel, status, reason FROM deliveries WHERE did = ? ORDER BY channel").all(did))
        deliveries.set(letter, [...(deliveries.get(letter) ?? []), delivery]);
      return q("SELECT letter, opens_on, time_zone, done, test FROM reminders WHERE did = ?")
        .all(did)
        .map((r) => ({
          letter: r.letter,
          opensOn: r.opens_on || null, // Finished ones have no date.
          timeZone: r.time_zone || null,
          done: !!r.done,
          test: !!r.test,
          deliveries: deliveries.get(r.letter) ?? [],
        }));
    },

    // For `seen`, here and in `turn`, see checkSeen.
    async set(did, letter, { opensOn, timeZone }, seen) {
      checkLetter(letter);
      if (!isDate(opensOn) || !isTimeZone(timeZone))
        throw new ReminderError(400, "That date or time zone isn't valid.");
      const { versions: [version, dateVersion], asked } = await versionsFor(did, letter);
      checkAsked(did, letter, asked);
      const when = { opensOn, timeZone };
      const old = q("SELECT * FROM reminders WHERE did = ? AND letter = ?").get(did, letter);
      // While it's off there's no date here to change. But a request to turn it on
      // may have read the letter just before this, so that one has to read it again.
      if (old?.done && !old.test) choices.mark(did, letter, version);
      if (old?.done || old?.test || !wanted(did)) return;
      // Nothing to do, unless it's moving to another day. Then this has to be the
      // newer change, or that one could still win.
      if (old && old.opens_on === opensOn && old.time_zone === timeZone && !mayChange(did, letter)) return;
      checkSeen(did, letter, seen);
      if (!old && !fits(did, letter, when)) throw full();
      const before = choices.get(did, letter, "reminder");
      // Brand new, so nobody has changed anything about it. One that was taken
      // away, or was there before they deleted their account, may still have a move
      // on its way. Then this date has to go to the ledger too, as the newer one.
      if (!old && !before && !choices.get(did, letter, "date") && !notSaved(did, letter).length) return save(did, letter, when, version);
      // It was taken away before, so this turns it on again.
      if (!old && before && before.value !== "on") {
        if (!(await change({ did, item: letter, kind: "reminder", value: "on", version }, () => save(did, letter, when, version)))) return;
        if (!choices.isNewest(did, letter, "reminder", version)) return;
        return void (await changeDate(did, letter, when, dateVersion));
      }
      await changeDate(did, letter, when, dateVersion, !old);
    },

    // Turns one letter's nudge off or back on. It can't be turned on once it's
    // due, but off always counts: it may still be waiting to go out.
    async turn(did, letter, { on, ...when }, seen) {
      if (typeof on !== "boolean") throw new ReminderError(400, "Choose on or off.");
      checkLetter(letter);
      if (!isDate(when.opensOn) || !isTimeZone(when.timeZone))
        throw new ReminderError(400, "That date or time zone isn't valid.");
      if (!on) stopped(did, letter);
      const { versions: [version, dateVersion], asked } = await versionsFor(did, letter);
      checkAsked(did, letter, asked);
      const old = q("SELECT test FROM reminders WHERE did = ? AND letter = ?").get(did, letter);
      if (old?.test || ((on || !old) && (!wanted(did) || nudgeAt(when) <= now()))) return;
      if (on) checkSeen(did, letter, seen);
      // It's already gone, so there's nothing to turn off.
      if (!on && !old && choices.get(did, letter, "reminder")?.value === "deleted") return;
      if (on && !fits(did, letter, when)) throw full();
      // The date is saved last, and may not be the one we have. Until then, this
      // says it's on its way.
      if (on) choices.mark(did, letter, dateVersion);
      if (!on) {
        neverAgain("did = ? AND letter = ?", did, letter);
        q("UPDATE deliveries SET status = 'stopping' WHERE did = ? AND letter = ? AND status = 'sending'").run(did, letter);
      }
      const done = await change({ did, item: letter, kind: "reminder", value: on ? "on" : "off", version }, () => {
        // A letter with no reminder yet gets a finished one, so it isn't added later.
        if (on ? endOldDay(did, letter) : !old) save(did, letter, when, version);
        if (!on) makes.reminder({ did, item: letter, value: "off" })();
      });
      // It had no date while it was off, so we can't tell if this is a new one.
      if (on && done && choices.isNewest(did, letter, "reminder", version)) await changeDate(did, letter, when, dateVersion);
    },

    async remove(did, letter) {
      checkLetter(letter);
      stopped(did, letter);
      if (q("SELECT 1 FROM reminders WHERE did = ? AND letter = ? AND test = 1").get(did, letter))
        return together(() => takeAway(did, letter));
      await change({ did, item: letter, kind: "reminder", value: "deleted", version: await versionFor(did) });
    },

    // For a letter whose date can't be read any more. Only takes away a reminder
    // that's still waiting for the date the app saw. One that was sent or turned
    // off stays, or it could come back once the date is fixed. This isn't their
    // choice, so the reminder is added again once the date can be read. A tab with
    // an old list has to read the letter first.
    async removeWaiting(did, letter, { opensOn, timeZone }) {
      checkLetter(letter);
      if (!isDate(opensOn) || !isTimeZone(timeZone))
        throw new ReminderError(400, "That date or time zone isn't valid.");
      const version = await versionFor(did);
      together(() => {
        const gone = q(`DELETE FROM reminders WHERE did = ? AND letter = ? AND done = 0 AND test = 0
          AND opens_on = ? AND time_zone = ? RETURNING 1`).get(did, letter, opensOn, timeZone);
        if (!gone) return;
        choices.mark(did, letter, version);
        stopped(did, letter);
        q("DELETE FROM deliveries WHERE did = ? AND letter = ? AND status = 'pending'").run(did, letter);
      });
    },

    // One run at a time. A call during a run waits for it, then runs again.
    async tick() {
      const before = running;
      const mine = (async () => {
        await before?.catch(() => {});
        await sendDue();
      })();
      running = mine;
      await mine;
    },
    // The switches for everyone: "sending" stops everything, "dms" only DMs.
    // Once this is called with false, nothing more is handed over, whatever the
    // ledger says. A message the service already has can't be called back.
    async setSwitch(name, on) {
      if (!SWITCHES.includes(name) || typeof on !== "boolean") throw new ReminderError(400, "Choose a switch, and on or off.");
      return switches.set(name, on, choices.ready);
    },
    // Messages we've started to send and don't know the end of yet. Ones that are
    // only waiting for their turn, or to be tried again, aren't counted.
    unfinished: () => q("SELECT count(*) AS n FROM deliveries WHERE status IN ('sending', 'stopping', 'reporting')").get().n,
    switches: switches.all,
    switchNumber: switches.number,
    // Whether the switches let this go out now. The ledger still has to agree.
    isOn: (channel) => switches.mark(channel) !== null,
    // Which channels are waiting for their service, until when, and why.
    waits: () => q("SELECT channel, until, reason FROM waits WHERE until > ? ORDER BY channel").all(now()).map((w) => ({ ...w })),
    // Our account is connected again, so DMs that waited for that can go. Any other
    // wait stays, such as one Bluesky asked for.
    dmsConnected: () => void db.run("DELETE FROM waits WHERE channel = 'dm' AND reason IN ('NotConnected', 'CantOpen')"),
    // When something next needs doing, or null. May be in the past. This uses
    // the saved times, so it's only right if tick() also runs once a day: that
    // works out the next 48 hours again, in case time zone rules changed.
    nextDue: () =>
      q(`SELECT min(at) AS at FROM (
           SELECT min(send_at) AS at FROM reminders WHERE done = 0 AND NOT ${UNRESOLVED} AND NOT ${LEAVING}
           UNION ALL SELECT min(next_try) FROM deliveries WHERE status IN ('sending', 'stopping', 'reporting')
           UNION ALL SELECT min(max(next_try, coalesce((SELECT until FROM waits WHERE waits.channel = deliveries.channel), 0)))
             FROM deliveries WHERE status = 'pending' AND NOT ${LEAVING} AND channel NOT IN (SELECT value FROM json_each(?))
           UNION ALL SELECT min(tell_at) FROM switches
           UNION ALL SELECT min(token_ends) FROM people WHERE confirmed = 0)`).get(paused()).at,
    // When the oldest reminder that hasn't gone out was due, whatever it's
    // waiting for, or null. What was turned off doesn't count. One that waited
    // for its person's daily limit counts from when there was room again.
    oldestWaiting: () =>
      q(`SELECT min(at) AS at FROM (
           SELECT min(send_at) AS at FROM reminders WHERE done = 0 AND NOT ${LEAVING}
           UNION ALL SELECT min(due) FROM deliveries WHERE NOT ${LEAVING} AND (status IN ('pending', 'sending')
             OR (status = 'reporting' AND outcome = 'pending')))`).get().at,
    isRestoring: choices.isRestoring,
    // Only while the office is being restored: see restore.js.
    restoring: { personAfter: putBack.personAfter, put: putBack.put, check: putBack.check, confirm: choices.confirm },
    start: async () => {
      await choices.ready();
      await settle();
    },
    // Once a day, before tick(): settles changes that were interrupted.
    settleChanges: async () => {
      const { count } = q("SELECT count FROM office").get();
      // First, and each by itself: one that can't be done doesn't stop the others, or
      // the rest of this. `repair` leaves them alone until they're done.
      const list = q("SELECT did FROM leaving ORDER BY saved").all();
      for (let i = 0; i < list.length; i += 20) await Promise.all(list.slice(i, i + 20).map(({ did }) => finishDeletion(did)));
      const left = q("SELECT count(*) AS n FROM leaving").get().n;
      if (left) note(`deletions: ${left} not finished yet`);
      await choices.repair({ things, missing, settle: settleChange, isLeaving, deletionsOf,
        isDeleted: (did, version) => versionsIn(notedDeletions(did)).some((done) => compareVersions(done, version) > 0) });
      // An address we refused because the account was deleted. Only its version is
      // left, and nothing else about them, so the deletion is made to cover it.
      const refused = `SELECT did, restore, count FROM choices WHERE kind = 'address' AND value = 'changed' AND did NOT IN
        (SELECT did FROM people UNION SELECT did FROM reminders UNION SELECT did FROM agents UNION SELECT did FROM leaving)`;
      for (const old of q(refused).all()) {
        const { did } = old;
        const version = await choices.version();
        // They may have chosen something while we waited, here or for the one before.
        // Anything they ask for after this is newer than the version we have. If
        // they're asking for something right now, the next run does it.
        const same = q(`${refused} AND did = ? AND restore = ? AND count = ?`).get(did, old.restore, old.count);
        if (!same || [...waiting].some((request) => request.did === did)) continue;
        // Nobody asked for this one, so it can't undo a newer sign-in. Noted first,
        // or the daily job couldn't tell if it has to finish this.
        choices.mark(deletedAs(did), "", version);
        await change({ did, kind: "account", value: "deleted", version }, (version) => deleteOlder(did, version));
      }
      q("UPDATE reminders SET moving = NULL WHERE moving <= ?").run(count);
    },
    clear: () => db.exec("DELETE FROM people; DELETE FROM reminders; DELETE FROM deliveries; DELETE FROM agents; DELETE FROM leaving; DELETE FROM totals; DELETE FROM choices; DELETE FROM to_confirm; DELETE FROM confirmation_emails; DELETE FROM sent_reminders; DELETE FROM waits;"),
    close: () => db.close(),
  };
}
