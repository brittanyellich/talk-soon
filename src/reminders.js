import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDate, isTimeZone, localDate, nudgeAt } from "./shared/dates.js";

const MINUTE = 60_000;
const RETRY_AFTER = [1, 10, 60, 360].map((n) => n * MINUTE);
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
  // A problem writing the log must never look like a failed send.
  const note = (text) => {
    try {
      log(text);
    } catch {}
  };
  const db = new DatabaseSync(file);
  db.exec(`
    -- Together these leave no copy of a removed email address in the database file.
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
    -- Agents a person has connected. Only a hash of the token is kept.
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY, did TEXT NOT NULL, name TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE, added INTEGER NOT NULL) STRICT;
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
  // Where to send, or null if the person has turned this off.
  const addressOf = ({ did, channel }) => {
    const p = person(did);
    if (!p?.delivery) return null;
    if (channel === "dm") return p.dm ? did : null;
    return p.confirmed ? p.email : null;
  };
  // Whether there's any way to nudge this person. If not, the server has no
  // reason to know about their letters.
  const reachable = (did) => CHANNELS.some((channel) => addressOf({ did, channel }));
  // Run after any change to someone's choices. Stops what they turned off, for
  // good: turning it back on later doesn't revive a nudge from before. If
  // nothing is left on, it also forgets the letters still waiting. The app adds
  // future ones back when the person turns a reminder on again.
  const tidy = (did) => {
    for (const channel of CHANNELS) {
      if (addressOf({ did, channel })) continue;
      q("UPDATE deliveries SET status = 'off' WHERE did = ? AND channel = ? AND status = 'pending'")
        .run(did, channel);
      // Already on its way out. It may arrive, but it won't be tried again.
      q("UPDATE deliveries SET status = 'stopping' WHERE did = ? AND channel = ? AND status = 'sending'")
        .run(did, channel);
    }
    if (reachable(did)) return;
    q("DELETE FROM reminders WHERE did = ? AND done = 0 AND test = 0").run(did);
    q(`UPDATE reminders SET ${DONE} WHERE did = ? AND done = 0`).run(did);
  };
  // An address nobody confirmed may be a stranger's. Don't keep it.
  const dropUnconfirmed = () =>
    q(`UPDATE people SET email = NULL, token = NULL, token_ends = NULL
       WHERE confirmed = 0 AND token_ends <= ?`).run(now());

  // Databases from before finished reminders lost their dates.
  together(() => {
    q(`UPDATE reminders SET ${DONE} WHERE done = 1`).run();
    dropUnconfirmed();
    for (const { did } of q("SELECT did FROM people").all()) tidy(did);
  });

  // Requests that are still arriving or waiting for something. Each one notes
  // what was turned off or deleted meanwhile, so an older request can't undo it.
  const waiting = new Set();
  const during = async (did, work) => {
    const request = { did, stopped: new Set() };
    waiting.add(request);
    try {
      return await work(request);
    } finally {
      waiting.delete(request);
    }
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
  const finish = (row, status, reason = null, next = 0) =>
    together(() => {
      // Turned off while it was being sent, so don't try again. This holds even
      // if it was turned back on since.
      if (status === "pending") {
        const saved = q("SELECT status FROM deliveries WHERE did = ? AND letter = ? AND channel = ?")
          .get(row.did, row.letter, row.channel);
        if (saved?.status === "stopping" || !addressOf(row)) [status, next] = ["off", 0];
      }
      q(`UPDATE deliveries SET status = ?, reason = ?, next_try = ?
         WHERE did = ? AND letter = ? AND channel = ?`).run(
        status, reason, next, row.did, row.letter, row.channel);
      if (row.test) return;
      if (status === "sent") count(`sent_${row.channel}`);
      if (status === "failed" || status === "unsure") count(status);
    });
  // A letter whose moment has passed is saved as finished, with no date.
  const save = (did, letter, { opensOn, timeZone }) => {
    const at = nudgeAt({ opensOn, timeZone });
    const late = at <= now();
    q(`INSERT INTO reminders (did, letter, opens_on, time_zone, send_at, done)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (did, letter) DO UPDATE SET opens_on = excluded.opens_on,
         time_zone = excluded.time_zone, send_at = excluded.send_at,
         done = excluded.done WHERE test = 0`).run(
      did, letter, late ? "" : opensOn, late ? "" : timeZone, late ? 0 : at, late ? 1 : 0);
  };
  const keyOf = (row) => `${row.did}/${row.letter}/${row.channel}`;

  // Rows left partway by a crash: ask the service before trying again.
  async function settle() {
    for (const row of q("SELECT * FROM deliveries WHERE status IN ('sending', 'stopping')").all()) {
      let found;
      try {
        found = await senders[row.channel].find(keyOf(row));
      } catch {
        found = undefined;
      }
      if (found === undefined) finish(row, "unsure", "NoAnswer");
      else finish(row, found ? "sent" : "pending");
      note(`${row.channel}: checked one that was left partway`);
    }
  }

  async function sendDue() {
    // Everything due becomes one row per letter and channel. The primary key
    // means a second row can't exist, however often this runs.
    together(() => {
      dropUnconfirmed();
      for (const r of q("SELECT * FROM reminders WHERE done = 0 AND send_at <= ?").all(now() + RECHECK)) {
        // send_at only narrows the search. Time zone rules may have changed
        // since it was saved, so work the moment out again.
        // Test letters have an exact time instead of a date.
        const at = r.test ? r.send_at : nudgeAt({ opensOn: r.opens_on, timeZone: r.time_zone });
        if (at !== r.send_at)
          q("UPDATE reminders SET send_at = ? WHERE did = ? AND letter = ?").run(at, r.did, r.letter);
        if (at > now()) continue;
        for (const channel of CHANNELS.filter((channel) => addressOf({ did: r.did, channel })))
          q(`INSERT OR IGNORE INTO deliveries (did, letter, channel, status, next_try, test)
             VALUES (?, ?, ?, 'pending', 0, ?)`).run(r.did, r.letter, channel, r.test);
        q(`UPDATE reminders SET ${DONE} WHERE did = ? AND letter = ?`).run(r.did, r.letter);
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
      let problem;
      try {
        await senders[row.channel].send({
          key: keyOf(row),
          to,
          text: `${row.test ? "[Test] " : ""}Told you we'd talk soon. A letter from your past self is ready to open: ${appUrl}/#/letter/${row.letter}`,
        });
      } catch (error) {
        problem = error ?? {};
      }
      // Only a failed send gets here with a problem. If saving the result
      // fails, the row stays on "sending" and settle() asks the service.
      if (!problem) {
        finish(row, "sent");
        note(`${row.channel}: sent one`);
        continue;
      }
      // It may have gone out. Leave it for settle() to check.
      if (problem.unclear) continue;
      const wait = RETRY_AFTER[row.tries];
      const reason = problem.code ?? "Failed";
      if (problem.final || wait === undefined) finish(row, "failed", reason);
      else finish(row, "pending", reason, now() + wait);
      note(`${row.channel}: couldn't send one (${reason})`);
    }
    await settle();
  }

  let running;
  return {
    settings,
    reachable,
    during,

    // Stops or restarts every DM and email, keeping the person's choices.
    setDelivery(did, on) {
      if (typeof on !== "boolean") throw new ReminderError(400, "Choose on or off.");
      if (!on) stopped(did, "delivery");
      together(() => {
        q(`INSERT INTO people (did, delivery) VALUES (?, ?)
           ON CONFLICT (did) DO UPDATE SET delivery = excluded.delivery`).run(did, on ? 1 : 0);
        tidy(did);
      });
      return settings(did);
    },

    // Everything held about one person. Totals stay: they don't say who.
    forget(did) {
      stopped(did, "account");
      together(() => {
        for (const table of ["people", "reminders", "deliveries", "agents"])
          q(`DELETE FROM ${table} WHERE did = ?`).run(did);
      });
    },

    // Returns the token once. After that nobody can see it again.
    addAgent(did, name) {
      const label = typeof name === "string" ? name.replace(/\p{C}/gu, "").trim() : "";
      if (!label || label.length > 60) throw new ReminderError(400, "Give the agent a name, up to 60 characters.");
      if (q("SELECT count(*) AS n FROM agents WHERE did = ?").get(did).n >= 20)
        throw new ReminderError(409, "You have 20 agents connected. Disconnect one first.");
      const token = randomBytes(32).toString("base64url");
      q("INSERT INTO agents (id, did, name, token, added) VALUES (?, ?, ?, ?, ?)")
        .run(randomBytes(16).toString("hex"), did, label, hash(token), now());
      return { token };
    },
    agents: (did) => q("SELECT id, name, added FROM agents WHERE did = ? ORDER BY added DESC").all(did).map((a) => ({ ...a })),
    removeAgent: (did, id) => {
      q("DELETE FROM agents WHERE did = ? AND id = ?").run(did, typeof id === "string" ? id : "");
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
    addTest(did, letter, timeZone) {
      checkLetter(letter);
      if (!isTimeZone(timeZone)) throw new ReminderError(400, "That time zone isn't valid.");
      if (!reachable(did))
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
      if (!on) stopped(did, "dm");
      return during(did, async (request) => {
        if (on && !(await senders.dm.canSend(did)))
          throw new ReminderError(
            409,
            "Your Bluesky chat settings don't let our account message you. Follow our account or allow messages from everyone, then try again.",
          );
        // Checking takes a moment. A newer "off" or a deletion wins.
        if (on && ["account", "delivery", "dm"].some((what) => request.stopped.has(what)))
          throw new ReminderError(409, "Your settings changed while we were checking. Try again.");
        together(() => {
          q(`INSERT INTO people (did, dm) VALUES (?, ?)
             ON CONFLICT (did) DO UPDATE SET dm = excluded.dm`).run(did, on ? 1 : 0);
          tidy(did);
        });
        return settings(did);
      });
    },

    async setEmail(did, email) {
      const value = typeof email === "string" ? email.trim() : "";
      if (value.length > 254 || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(value))
        throw new ReminderError(400, "That doesn't look like an email address.");
      const p = person(did);
      if (p && !p.delivery) throw new ReminderError(409, "Turn delivery back on first.");
      if (p?.confirmed && p.email === value) return settings(did);
      const token = randomBytes(32).toString("base64url");
      together(() => {
        q(`INSERT INTO people (did, email, token, token_ends) VALUES (?, ?, ?, ?)
           ON CONFLICT (did) DO UPDATE SET email = excluded.email, confirmed = 0,
             token = excluded.token, token_ends = excluded.token_ends`).run(
          did, value, hash(token), now() + CONFIRM_FOR);
        tidy(did);
      });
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
      stopped(did, "email");
      together(() => {
        q(`UPDATE people SET email = NULL, confirmed = 0, token = NULL,
           token_ends = NULL WHERE did = ?`).run(did);
        tidy(did);
      });
      return settings(did);
    },

    list: (did) =>
      q("SELECT letter, opens_on, time_zone, done, test FROM reminders WHERE did = ?")
        .all(did)
        .map((r) => ({
          letter: r.letter,
          opensOn: r.opens_on || null, // Finished ones have no date.
          timeZone: r.time_zone || null,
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
      save(did, letter, { opensOn, timeZone });
    },

    // Turns one letter's nudge off or back on, until it's due.
    turn(did, letter, { on, ...when }) {
      if (typeof on !== "boolean") throw new ReminderError(400, "Choose on or off.");
      checkLetter(letter);
      if (!isDate(when.opensOn) || !isTimeZone(when.timeZone))
        throw new ReminderError(400, "That date or time zone isn't valid.");
      if (!on) stopped(did, letter);
      if (!reachable(did) || nudgeAt(when) <= now()) return;
      together(() => {
        save(did, letter, when);
        if (!on) q(`UPDATE reminders SET ${DONE} WHERE did = ? AND letter = ? AND test = 0`).run(did, letter);
      });
    },

    remove(did, letter) {
      checkLetter(letter);
      stopped(did, letter);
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
    clear: () => db.exec("DELETE FROM people; DELETE FROM reminders; DELETE FROM deliveries; DELETE FROM agents; DELETE FROM totals;"),
    close: () => db.close(),
  };
}
