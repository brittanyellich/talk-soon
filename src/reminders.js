import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDate, isTimeZone, nudgeAt } from "./shared/dates.js";

const MINUTE = 60_000;
const RETRY_AFTER = [1, 10, 60, 360].map((n) => n * MINUTE);
const RECHECK = 48 * 60 * MINUTE;
const CONFIRM_FOR = 24 * 60 * MINUTE;
const hash = (token) => createHash("sha256").update(token).digest("hex");

export class ReminderError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Knows who to nudge, how, when, and which letter. Never given letter text.
export function createReminders({
  file = ":memory:",
  now,
  senders,
  appUrl,
  log = () => {},
}) {
  const db = new DatabaseSync(file);
  db.exec(`
    -- Together these leave no copy of a removed email address on disk.
    PRAGMA journal_mode = DELETE;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS people (
      did TEXT PRIMARY KEY, dm INTEGER NOT NULL DEFAULT 0,
      email TEXT, confirmed INTEGER NOT NULL DEFAULT 0,
      token TEXT, token_ends INTEGER) STRICT;
    CREATE TABLE IF NOT EXISTS reminders (
      did TEXT NOT NULL, letter TEXT NOT NULL,
      opens_on TEXT NOT NULL, time_zone TEXT NOT NULL,
      send_at INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (did, letter)) STRICT;
    CREATE TABLE IF NOT EXISTS deliveries (
      did TEXT NOT NULL, letter TEXT NOT NULL, channel TEXT NOT NULL,
      status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
      next_try INTEGER NOT NULL, reason TEXT,
      PRIMARY KEY (did, letter, channel)) STRICT;
  `);
  const q = (sql) => db.prepare(sql);
  const person = (did) => q("SELECT * FROM people WHERE did = ?").get(did);
  const together = (work) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  const settings = (did) => {
    const p = person(did);
    return {
      chosen: !!p,
      dm: !!p?.dm,
      email: p?.email ?? null,
      emailConfirmed: !!p?.confirmed,
    };
  };
  const checkLetter = (letter) => {
    if (typeof letter !== "string" || !/^[2-7a-z]{13}$/.test(letter))
      throw new ReminderError(400, "That isn't a letter key.");
  };
  const finish = (row, status, reason = null, next = 0) =>
    q(`UPDATE deliveries SET status = ?, reason = ?, next_try = ?
       WHERE did = ? AND letter = ? AND channel = ?`).run(
      status, reason, next, row.did, row.letter, row.channel);
  const keyOf = (row) => `${row.did}/${row.letter}/${row.channel}`;
  const addressOf = (row) => {
    const p = person(row.did);
    if (row.channel === "dm") return p?.dm ? row.did : null;
    return p?.confirmed ? p.email : null;
  };

  // Rows left on "sending" by a crash: ask the service before trying again.
  async function settle() {
    for (const row of q("SELECT * FROM deliveries WHERE status = 'sending'").all()) {
      let found;
      try {
        found = await senders[row.channel].find(keyOf(row));
      } catch {
        found = undefined;
      }
      if (found === undefined) finish(row, "unsure", "NoAnswer");
      else finish(row, found ? "sent" : "pending");
      log(`${row.channel}: checked one after a restart`);
    }
  }

  async function sendDue() {
    // Everything due becomes one row per letter and channel. The primary key
    // means a second row can't exist, however often this runs.
    together(() => {
      for (const r of q("SELECT * FROM reminders WHERE done = 0 AND send_at <= ?").all(now() + RECHECK)) {
        // send_at only narrows the search. Time zone rules may have changed
        // since it was saved, so work the moment out again.
        const at = nudgeAt({ opensOn: r.opens_on, timeZone: r.time_zone });
        if (at !== r.send_at)
          q("UPDATE reminders SET send_at = ? WHERE did = ? AND letter = ?").run(at, r.did, r.letter);
        if (at > now()) continue;
        const p = person(r.did);
        for (const channel of [p?.dm && "dm", p?.confirmed && "email"].filter(Boolean))
          q(`INSERT OR IGNORE INTO deliveries (did, letter, channel, status, next_try)
             VALUES (?, ?, ?, 'pending', 0)`).run(r.did, r.letter, channel);
        q("UPDATE reminders SET done = 1 WHERE did = ? AND letter = ?").run(r.did, r.letter);
      }
    });
    for (const row of q("SELECT * FROM deliveries WHERE status = 'pending' AND next_try <= ?").all(now())) {
      const claimed = q(`UPDATE deliveries SET status = 'sending', tries = tries + 1
        WHERE did = ? AND letter = ? AND channel = ? AND status = 'pending'`)
        .run(row.did, row.letter, row.channel).changes;
      if (!claimed) continue;
      const to = addressOf(row);
      if (!to) {
        finish(row, "off");
        continue;
      }
      try {
        await senders[row.channel].send({
          key: keyOf(row),
          to,
          text: `Told you we'd talk soon. A letter from your past self is ready to open: ${appUrl}/#/letter/${row.letter}`,
        });
        finish(row, "sent");
        log(`${row.channel}: sent one`);
      } catch (error) {
        if (error.unclear) {
          // It may have gone out. Leave it for settle() to check.
          continue;
        }
        const wait = RETRY_AFTER[row.tries];
        if (error.final || wait === undefined)
          finish(row, "failed", error.code ?? "Failed");
        else finish(row, "pending", error.code ?? "Failed", now() + wait);
        log(`${row.channel}: couldn't send one (${error.code ?? "Failed"})`);
      }
    }
    await settle();
  }

  let running;
  return {
    settings,

    async setDm(did, on) {
      if (typeof on !== "boolean") throw new ReminderError(400, "Choose on or off.");
      if (on && !(await senders.dm.canSend(did)))
        throw new ReminderError(
          409,
          "Your Bluesky chat settings don't let our account message you. Follow our account or allow messages from everyone, then try again.",
        );
      q(`INSERT INTO people (did, dm) VALUES (?, ?)
         ON CONFLICT (did) DO UPDATE SET dm = excluded.dm`).run(did, on ? 1 : 0);
      return settings(did);
    },

    async setEmail(did, email) {
      const value = typeof email === "string" ? email.trim() : "";
      if (value.length > 254 || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(value))
        throw new ReminderError(400, "That doesn't look like an email address.");
      const p = person(did);
      if (p?.confirmed && p.email === value) return settings(did);
      const token = randomBytes(32).toString("base64url");
      q(`INSERT INTO people (did, email, token, token_ends) VALUES (?, ?, ?, ?)
         ON CONFLICT (did) DO UPDATE SET email = excluded.email, confirmed = 0,
           token = excluded.token, token_ends = excluded.token_ends`).run(
        did, value, hash(token), now() + CONFIRM_FOR);
      await senders.email.send({
        key: `confirm/${hash(token)}`,
        to: value,
        text: `Confirm this address for Talk Soon reminders: ${appUrl}/#/confirm/${token}`,
      });
      return settings(did);
    },

    confirmEmail(token) {
      const done =
        typeof token === "string" &&
        q(`UPDATE people SET confirmed = 1, token = NULL, token_ends = NULL
           WHERE token = ? AND token_ends > ?`).run(hash(token), now()).changes;
      if (!done)
        throw new ReminderError(400, "This link has expired or was already used.");
    },

    removeEmail(did) {
      q(`UPDATE people SET email = NULL, confirmed = 0, token = NULL,
         token_ends = NULL WHERE did = ?`).run(did);
      return settings(did);
    },

    list: (did) =>
      q("SELECT letter, opens_on, time_zone, done FROM reminders WHERE did = ?")
        .all(did)
        .map((r) => ({
          letter: r.letter,
          opensOn: r.opens_on,
          timeZone: r.time_zone,
          done: !!r.done,
          deliveries: q(`SELECT channel, status, reason FROM deliveries
            WHERE did = ? AND letter = ? ORDER BY channel`).all(did, r.letter),
        })),

    set(did, letter, { opensOn, timeZone }) {
      checkLetter(letter);
      if (!isDate(opensOn) || !isTimeZone(timeZone))
        throw new ReminderError(400, "That date or time zone isn't valid.");
      const old = q("SELECT * FROM reminders WHERE did = ? AND letter = ?").get(did, letter);
      if (old?.done) return;
      if (old && old.opens_on === opensOn && old.time_zone === timeZone) return;
      const at = nudgeAt({ opensOn, timeZone });
      q(`INSERT INTO reminders (did, letter, opens_on, time_zone, send_at, done)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (did, letter) DO UPDATE SET opens_on = excluded.opens_on,
           time_zone = excluded.time_zone, send_at = excluded.send_at,
           done = excluded.done`).run(
        did, letter, opensOn, timeZone, at, at <= now() ? 1 : 0);
    },

    // Turns one letter's nudge off or back on, until it's due.
    turn(did, letter, { on, ...when }) {
      if (typeof on !== "boolean") throw new ReminderError(400, "Choose on or off.");
      this.set(did, letter, when);
      q(`UPDATE reminders SET done = ? WHERE did = ? AND letter = ? AND send_at > ?`)
        .run(on ? 0 : 1, did, letter, now());
    },

    remove(did, letter) {
      checkLetter(letter);
      together(() => {
        q("DELETE FROM reminders WHERE did = ? AND letter = ?").run(did, letter);
        q("DELETE FROM deliveries WHERE did = ? AND letter = ?").run(did, letter);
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
    start: settle,
    clear: () => db.exec("DELETE FROM people; DELETE FROM reminders; DELETE FROM deliveries;"),
    close: () => db.close(),
  };
}
