import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDate, isTimeZone, localDate, nudgeAt } from "./shared/dates.js";

const MINUTE = 60_000;
const RETRY_AFTER = [1, 10, 60, 360].map((n) => n * MINUTE);
const RECHECK = 48 * 60 * MINUTE;
const CONFIRM_FOR = 24 * 60 * MINUTE;
export const TEST_DELAY = 5 * MINUTE;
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
      token TEXT, token_ends INTEGER,
      delivery INTEGER NOT NULL DEFAULT 1) STRICT;
    CREATE TABLE IF NOT EXISTS reminders (
      did TEXT NOT NULL, letter TEXT NOT NULL,
      opens_on TEXT NOT NULL, time_zone TEXT NOT NULL,
      send_at INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0,
      test INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (did, letter)) STRICT;
    CREATE TABLE IF NOT EXISTS deliveries (
      did TEXT NOT NULL, letter TEXT NOT NULL, channel TEXT NOT NULL,
      status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
      next_try INTEGER NOT NULL, reason TEXT,
      test INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (did, letter, channel)) STRICT;
    -- Totals by week. Never says who, or which letter.
    CREATE TABLE IF NOT EXISTS totals (
      week TEXT NOT NULL, name TEXT NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY (week, name)) STRICT;
  `);
  const q = (sql) => db.prepare(sql);
  // Databases made before these columns existed.
  for (const [table, column, fallback] of [
    ["people", "delivery", 1],
    ["reminders", "test", 0],
    ["deliveries", "test", 0],
  ])
    if (!q(`PRAGMA table_info(${table})`).all().some((c) => c.name === column))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT ${fallback}`);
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
      delivery: p ? !!p.delivery : true,
      dm: !!p?.dm,
      email: p?.email ?? null,
      emailConfirmed: !!p?.confirmed,
    };
  };
  // Whether there's any way to nudge this person. If not, the server has no
  // reason to know about their letters.
  const reachable = (did) => {
    const p = person(did);
    return !!p?.delivery && (!!p.dm || !!p.email);
  };
  // Forgets letters still waiting. The app adds future ones back if the person
  // turns a reminder on again, so letters that arrived meanwhile stay quiet.
  const forgetWaiting = (did) => {
    if (reachable(did)) return;
    q("DELETE FROM deliveries WHERE did = ? AND status = 'pending' AND test = 0").run(did);
    q("DELETE FROM reminders WHERE did = ? AND done = 0 AND test = 0").run(did);
    q("UPDATE deliveries SET status = 'off' WHERE did = ? AND status = 'pending'").run(did);
    q("UPDATE reminders SET done = 1 WHERE did = ? AND test = 1").run(did);
  };
  const count = (name) => {
    const day = new Date(now());
    day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7)); // Monday
    q(`INSERT INTO totals (week, name, count) VALUES (?, ?, 1)
       ON CONFLICT (week, name) DO UPDATE SET count = count + 1`)
      .run(day.toISOString().slice(0, 10), name);
  };
  const checkLetter = (letter) => {
    if (typeof letter !== "string" || !/^[2-7a-z]{13}$/.test(letter))
      throw new ReminderError(400, "That isn't a letter key.");
  };
  const finish = (row, status, reason = null, next = 0) =>
    together(() => {
      q(`UPDATE deliveries SET status = ?, reason = ?, next_try = ?
         WHERE did = ? AND letter = ? AND channel = ?`).run(
        status, reason, next, row.did, row.letter, row.channel);
      if (row.test) return;
      if (status === "sent") count(`sent_${row.channel}`);
      if (status === "failed" || status === "unsure") count(status);
    });
  const keyOf = (row) => `${row.did}/${row.letter}/${row.channel}`;
  const addressOf = (row) => {
    const p = person(row.did);
    if (!p?.delivery) return null;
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
        // Test letters have an exact time instead of a date.
        const at = r.test ? r.send_at : nudgeAt({ opensOn: r.opens_on, timeZone: r.time_zone });
        if (at !== r.send_at)
          q("UPDATE reminders SET send_at = ? WHERE did = ? AND letter = ?").run(at, r.did, r.letter);
        if (at > now()) continue;
        const p = person(r.did);
        const channels = p?.delivery ? [p.dm && "dm", p.confirmed && "email"].filter(Boolean) : [];
        for (const channel of channels)
          q(`INSERT OR IGNORE INTO deliveries (did, letter, channel, status, next_try, test)
             VALUES (?, ?, ?, 'pending', 0, ?)`).run(r.did, r.letter, channel, r.test);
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
          text: `${row.test ? "[Test] " : ""}Told you we'd talk soon. A letter from your past self is ready to open: ${appUrl}/#/letter/${row.letter}`,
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
    reachable,

    // Stops or restarts every DM and email, keeping the person's choices.
    setDelivery(did, on) {
      if (typeof on !== "boolean") throw new ReminderError(400, "Choose on or off.");
      together(() => {
        q(`INSERT INTO people (did, delivery) VALUES (?, ?)
           ON CONFLICT (did) DO UPDATE SET delivery = excluded.delivery`).run(did, on ? 1 : 0);
        forgetWaiting(did);
      });
      return settings(did);
    },

    // Everything held about one person. Totals stay: they don't say who.
    forget: (did) =>
      together(() => {
        for (const table of ["people", "reminders", "deliveries"])
          q(`DELETE FROM ${table} WHERE did = ?`).run(did);
      }),

    // `where` is set by our own code, never by the caller.
    countSealed(where) {
      if (!["browser", "agent"].includes(where)) throw new Error("Unknown place");
      count(`sealed_${where}`);
    },

    totals() {
      const weeks = {};
      const all = { sealed_browser: 0, sealed_agent: 0, sent_dm: 0, sent_email: 0, failed: 0, unsure: 0 };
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
    addTest(did, letter, timeZone) {
      checkLetter(letter);
      if (!isTimeZone(timeZone)) throw new ReminderError(400, "That time zone isn't valid.");
      const p = person(did);
      if (!p?.delivery || !(p.dm || p.confirmed))
        throw new ReminderError(409, "Turn on delivery and a DM or confirmed email first, or there's nothing to test.");
      const at = now() + TEST_DELAY;
      q(`INSERT INTO reminders (did, letter, opens_on, time_zone, send_at, test)
         VALUES (?, ?, ?, ?, ?, 1)`).run(did, letter, localDate(at, timeZone), timeZone, at);
    },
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
        q("DELETE FROM reminders WHERE did = ? AND letter = ?").run(did, letter);
        q("DELETE FROM deliveries WHERE did = ? AND letter = ?").run(did, letter);
      }),

    async setDm(did, on) {
      if (typeof on !== "boolean") throw new ReminderError(400, "Choose on or off.");
      if (on && !(await senders.dm.canSend(did)))
        throw new ReminderError(
          409,
          "Your Bluesky chat settings don't let our account message you. Follow our account or allow messages from everyone, then try again.",
        );
      q(`INSERT INTO people (did, dm) VALUES (?, ?)
         ON CONFLICT (did) DO UPDATE SET dm = excluded.dm`).run(did, on ? 1 : 0);
      together(() => forgetWaiting(did));
      return settings(did);
    },

    async setEmail(did, email) {
      const value = typeof email === "string" ? email.trim() : "";
      if (value.length > 254 || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(value))
        throw new ReminderError(400, "That doesn't look like an email address.");
      const p = person(did);
      if (p && !p.delivery) throw new ReminderError(409, "Turn delivery back on first.");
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
      together(() => forgetWaiting(did));
      return settings(did);
    },

    list: (did) =>
      q("SELECT letter, opens_on, time_zone, done, test FROM reminders WHERE did = ?")
        .all(did)
        .map((r) => ({
          letter: r.letter,
          opensOn: r.opens_on,
          timeZone: r.time_zone,
          done: !!r.done,
          test: !!r.test,
          deliveries: q(`SELECT channel, status, reason FROM deliveries
            WHERE did = ? AND letter = ? ORDER BY channel`).all(did, r.letter),
        })),

    set(did, letter, { opensOn, timeZone }) {
      checkLetter(letter);
      if (!isDate(opensOn) || !isTimeZone(timeZone))
        throw new ReminderError(400, "That date or time zone isn't valid.");
      const old = q("SELECT * FROM reminders WHERE did = ? AND letter = ?").get(did, letter);
      if (old?.done || old?.test || !reachable(did)) return;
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
    clear: () => db.exec("DELETE FROM people; DELETE FROM reminders; DELETE FROM deliveries; DELETE FROM totals;"),
    close: () => db.close(),
  };
}
